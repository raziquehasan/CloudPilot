"""Offline collector regressions. Filesystem tests require a disposable Linux root."""
import importlib.util
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("collector", Path(__file__).with_name("cloudpilot-release-evidence.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
IDENTITY = {"boot_id": "12345678-1234-1234-1234-123456789abc",
            "docker_invocation": "1" * 32, "firewall_invocation": "2" * 32}
NOW = 123456789
MODE = "deploy"
GATE = "queue-drain"
RUNTIME = "00000001-1000-4000-8000-000000000001"
DEPLOYMENT = "00000002-1000-4000-8000-000000000002"
PROJECT = "00000003-1000-4000-8000-000000000003"
WORKSPACE = "00000004-1000-4000-8000-000000000004"
BUILD = "00000005-1000-4000-8000-000000000005"


def retention_scope():
    return dict(IDENTITY, old_sha=collector.OLD, new_sha=collector.NEW, mode="deploy", reference="approval-1",
                interval_seconds=1, retained_runtimes=[RUNTIME],
                expected_workloads=dict.fromkeys(list(collector.DB_TABLES)[:4], 1),
                backend_transport={
                    "topology": "ssh-tunnel", "unit": "cloudpilot-execution-tunnel.service",
                    "listen": "127.0.0.1", "local_port": 18094, "destination": "cloudpilot-tunnel@172.31.14.213",
                    "remote_listen": "127.0.0.1", "remote_port": 18094,
                    "identity_file": "/fixture/key", "known_hosts": "/fixture/hosts",
                    "host_key_sha256": "SHA256:" + "A" * 43, "upstream_port": 18090,
                }, isolated_retention={
                    "backend_id": "backend-test", "bind_address": "172.31.14.213", "network_prefix": "cloudpilot",
                    "port_min": 20000, "port_max": 60999, "network": {
                        "region": "ap-south-1", "vpc_id": "vpc-01234567", "backend_instance": "i-01234567",
                        "control_instance": "i-12345678", "control_sg": "sg-01234567", "control_address": "172.31.8.205",
                        "firewall_sha256": "f" * 64,
                    }, "runtimes": [{
                        "runtime_id": RUNTIME, "deployment_id": DEPLOYMENT, "project_id": PROJECT,
                        "workspace_id": WORKSPACE, "container_id": "a" * 64, "image_id": "sha256:" + "b" * 64,
                        "network_id": "c" * 64, "attempt": 1, "container_port": 3000, "host_port": 32768,
                        "started_at": "2026-01-01T00:00:00.123456789Z", "restart_count": 0, "health_path": "/",
                    }],
                })


class RetentionTests(unittest.TestCase):
    def test_scope_validation_rejects_unapproved_addresses_and_tampering(self):
        scope = retention_scope()
        self.assertEqual(collector.approved_retention(scope)[0], [RUNTIME])
        with patch.object(collector, "PHASE6", True), patch.object(collector, "secure_json", return_value=scope):
            self.assertEqual(collector.load_scope(IDENTITY, "deploy", "database-outbox-drain"), scope)
            for address in ("172.31.14.214", "8.8.8.8", "0.0.0.0", "127.0.0.1"):
                with self.subTest(address=address), patch.dict(scope["isolated_retention"], bind_address=address):
                    with self.assertRaisesRegex(collector.Refusal, "invalid-isolated-runtime-policy"):
                        collector.load_scope(IDENTITY, "deploy", "database-outbox-drain")
            for port in (0, 19999, 61000, 65536, True):
                with self.subTest(port=port), patch.dict(scope["isolated_retention"]["runtimes"][0], host_port=port):
                    with self.assertRaisesRegex(collector.Refusal, "invalid-isolated-runtime-approval"):
                        collector.load_scope(IDENTITY, "deploy", "database-outbox-drain")
            with patch.dict(scope, arbitrary_override=True):
                with self.assertRaisesRegex(collector.Refusal, "unapproved-observer-scope"):
                    collector.load_scope(IDENTITY, "deploy", "database-outbox-drain")
            with self.assertRaisesRegex(collector.Refusal, "unapproved-observer-scope"):
                collector.load_scope(IDENTITY, "resume", "database-outbox-drain")

    def test_isolated_approval_changes_invalidate_evidence(self):
        scope = retention_scope()
        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "verify_backend_transport", return_value={"invocation": "fixture"})):
            binding = collector.evidence_binding("deploy", scope)
            record = collector.evidence("database-outbox-drain", "deploy", IDENTITY, "approval-1", NOW, binding)
            for path, key, value in (
                (("isolated_retention",), "backend_id", "different-backend"),
                (("isolated_retention",), "bind_address", "172.31.14.214"),
                (("isolated_retention",), "port_min", 21000),
                (("isolated_retention", "network"), "firewall_sha256", "0" * 64),
                (("isolated_retention", "runtimes", 0), "container_id", "e" * 64),
                (("isolated_retention", "runtimes", 0), "host_port", 32769),
            ):
                modified = deepcopy(scope)
                target = modified
                for part in path:
                    target = target[part]
                target[key] = value
                digest = collector.evidence_binding("deploy", modified)
                with self.subTest(key=key), self.assertRaisesRegex(collector.Refusal, "conflicting-evidence"):
                    collector.validate_record(record, "database-outbox-drain", "deploy", IDENTITY, NOW, digest)

    def test_backend_runtime_observation_refuses_identity_binding_or_restart_drift(self):
        policy = retention_scope()["isolated_retention"]
        document = {"backend_id": "backend-test", "bind_address": "172.31.14.213", "network_prefix": "cloudpilot",
                    "runtimes": [{
                        "runtime_id": RUNTIME, "deployment_id": DEPLOYMENT, "project_id": PROJECT,
                        "workspace_id": WORKSPACE, "container_id": "a" * 64, "image_id": "sha256:" + "b" * 64,
                        "network_id": "c" * 64, "attempt": "1", "network_name": "cloudpilot-net-" + PROJECT,
                        "ports": {"3000/tcp": [{"HostIp": "172.31.14.213", "HostPort": "32768"}]},
                        "started_at": "2026-01-01T00:00:00.123456789Z", "restart_count": 0,
                    }]}
        collector.verify_retained_backend(document, policy)
        with patch.dict(document, backend_id="other"), self.assertRaises(collector.Refusal):
            collector.verify_retained_backend(document, policy)
        for key, value in (("container_id", "d" * 64), ("image_id", "sha256:" + "d" * 64),
                           ("runtime_id", PROJECT), ("project_id", WORKSPACE), ("deployment_id", RUNTIME),
                           ("workspace_id", PROJECT), ("restart_count", 1), ("started_at", "2026-01-01T00:00:01Z"),
                           ("ports", {"3000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "32768"}]})):
            with self.subTest(key=key), patch.dict(document["runtimes"][0], {key: value}):
                with self.assertRaises(collector.Refusal):
                    collector.verify_retained_backend(document, policy)
        with patch.dict(document, runtimes=document["runtimes"] * 2), self.assertRaises(collector.Refusal):
            collector.verify_retained_backend(document, policy)

    def test_backend_authentication_and_availability(self):
        scope = retention_scope()
        with (patch.object(collector, "secure_json", return_value={"token": "t" * 32}),
              patch.object(collector.http.client, "HTTPConnection") as factory):
            connection = factory.return_value
            response = connection.getresponse.return_value.__enter__.return_value
            for status, reason in ((401, "authentication-failed"), (403, "authentication-failed"),
                                   (409, "observation-unavailable"), (503, "observation-unavailable")):
                response.status = status
                with self.subTest(status=status), self.assertRaisesRegex(collector.Refusal, reason):
                    collector.fetch_retained_backend(scope["backend_transport"])
            connection.request.side_effect = ConnectionRefusedError()
            with self.assertRaisesRegex(collector.Refusal, "observation-unavailable"):
                collector.fetch_retained_backend(scope["backend_transport"])
            factory.assert_called_with("127.0.0.1", 18094, timeout=5)

    def test_live_security_group_allows_only_pinned_control_plane_and_retained_ports(self):
        policy = retention_scope()["isolated_retention"]
        pins = policy["network"]
        group = "sg-01234568"
        owner = "123456789012"
        def interface(instance, address, attached_group):
            return {"VpcId": pins["vpc_id"], "OwnerId": owner, "Status": "in-use", "PrivateIpAddress": address,
                    "Attachment": {"InstanceId": instance, "Status": "attached"}, "Groups": [{"GroupId": attached_group}]}
        backend = interface(pins["backend_instance"], policy["bind_address"], group)
        control = interface(pins["control_instance"], pins["control_address"], pins["control_sg"])
        rule = {"GroupId": group, "GroupOwnerId": owner, "IsEgress": False, "IpProtocol": "tcp",
                "FromPort": 20000, "ToPort": 60999, "ReferencedGroupInfo": {"GroupId": pins["control_sg"], "UserId": owner}}
        def verify(rules, sources):
            with patch.object(collector, "aws_network_read", side_effect=[
                {"NetworkInterfaces": [backend]}, {"NetworkInterfaces": sources}, {"SecurityGroupRules": rules},
            ]):
                collector.verify_isolated_security_groups(policy)
        verify([rule], [control])
        for combined, sources, reason in (
            ([rule, dict(rule, CidrIpv4="0.0.0.0/0")], [control], "ingress-source"),
            ([rule, dict(rule, CidrIpv6="::/0")], [control], "ingress-source"),
            ([dict(rule, IpProtocol="-1")], [control], "ingress-protocol"),
            ([dict(rule, FromPort=32769)], [control], "port-not-authorized"),
            ([rule], [control, dict(control)], "network-interfaces"),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(collector.Refusal, reason):
                verify(combined, sources)

    def test_phase6_drain_observes_backend_twice_and_rejects_drift(self):
        for mode in ("deploy", "resume", "rollback"):
            scope = dict(retention_scope(), mode=mode)
            with (self.subTest(mode=mode), patch.object(collector, "PHASE6", True),
                  patch.object(collector, "database_counts", return_value={"retained_runtimes": 1}),
                  patch.object(collector, "require_dispatch_settled", return_value={}),
                  patch.object(collector.time, "sleep"), patch.object(collector, "observe_isolated_retention") as observe):
                collector.observe_drain("database-outbox-drain", scope)
                self.assertEqual(observe.call_count, 2)
                observe.side_effect = [None, collector.Refusal("unapproved-backend-runtime-observation")]
                with self.assertRaisesRegex(collector.Refusal, "unapproved-backend-runtime-observation"):
                    collector.observe_drain("database-outbox-drain", scope)


class EvidenceTests(unittest.TestCase):
    def test_cutover_refresh_collects_new_records_only_after_operator_approval(self):
        scope = {"reference": "fixture", "interval_seconds": 1}
        binding = "a" * 64
        expected = (scope["reference"], binding, IDENTITY["docker_invocation"], IDENTITY["firewall_invocation"])
        for fault in (None, "authorization", "observer-scope", "tunnel", "firewall", "expiration", "containment"):
            with self.subTest(fault=fault), ExitStack() as stack:
                def mock(name, **kwargs):
                    return stack.enter_context(patch.object(collector, name, **kwargs))

                mock("PHASE6", new=True)
                stack.enter_context(patch.object(collector.os, "geteuid", return_value=0, create=True))
                stack.enter_context(patch.object(collector.sys.stdin, "isatty", return_value=True))
                stack.enter_context(patch.object(collector.time, "time", return_value=NOW))
                identity = mock("scope_identity", return_value=IDENTITY)
                load_scope = mock("load_scope", return_value=scope)
                dependency_binding = mock("evidence_binding", return_value=binding)
                barrier = mock("live_submission_barrier")
                publisher = mock("publish")
                mock("evidence_directory", return_value=Path("/fixture"))
                approved = False

                def confirm(*_):
                    nonlocal approved
                    if fault == "authorization":
                        raise collector.Refusal("operator-attestation-not-confirmed")
                    if fault == "observer-scope":
                        load_scope.return_value = dict(scope, interval_seconds=2)
                    if fault == "tunnel":
                        dependency_binding.return_value = "b" * 64
                    if fault == "firewall":
                        identity.return_value = dict(IDENTITY, firewall_invocation="3" * 32)
                    if fault == "containment":
                        barrier.side_effect = collector.Refusal("database-submission-fence-unverified")
                    approved = True

                def observe(gate, selected):
                    self.assertTrue(approved)
                    self.assertEqual(selected, scope)
                    return NOW - (121 if fault == "expiration" and gate == GATE else 0), {}

                mock("confirm_attestation", side_effect=confirm)
                mock("observe_drain", side_effect=observe)
                if fault:
                    reason = {"authorization": "operator-attestation-not-confirmed", "expiration": "age=121.000s maximum=120s",
                              "containment": "database-submission-fence-unverified"}.get(fault, "scope-changed")
                    with self.assertRaisesRegex(collector.Refusal, reason):
                        collector.refresh_cutover_drain(MODE, expected)
                    publisher.assert_not_called()
                else:
                    collector.refresh_cutover_drain(MODE, expected)
                    records = [call.args[1] for call in publisher.call_args_list]
                    self.assertEqual([record["gate"] for record in records], list(collector.SHORT_LIVED))
                    self.assertEqual(records[0]["source"], "operator-attestation")
                    self.assertTrue(all(record["mode"] == MODE and record["dependency_binding"] == binding
                                        and record["observed_at"] == NOW and record["reference"] == scope["reference"]
                                        for record in records))

    def test_approved_stopped_worker_requires_an_empty_identity_and_live_barrier(self):
        properties = {
            "LoadState": "loaded", "ActiveState": "inactive", "SubState": "dead", "Result": "success",
            "MainPID": "0", "ControlPID": "0", "NeedDaemonReload": "no", "ControlGroup": "",
            "User": "cloudpilot-worker", "Group": "cloudpilot-worker", "WorkingDirectory": collector.OLD_ROOT,
        }
        scope = {"previous_worker_stopped": True}
        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "unit_property", side_effect=lambda _, key: properties[key]),
              patch.object(Path, "exists", return_value=False),
              patch.object(collector, "run", side_effect=lambda command: "1002" if command[0] == "id" else "0\n1001") as run,
              patch.object(collector, "live_submission_barrier") as barrier):
            collector.verify_stopped_previous_worker("preflight", scope)
            barrier.assert_called_once_with("preflight", scope)
            for key, value in (("ActiveState", "failed"), ("MainPID", "9"), ("ControlPID", "9"),
                               ("User", "ubuntu"), ("WorkingDirectory", "/wrong"), ("ControlGroup", "/")):
                with self.subTest(key=key), patch.dict(properties, {key: value}), self.assertRaises(collector.Refusal):
                    collector.verify_stopped_previous_worker("deploy", scope)
            with self.assertRaisesRegex(collector.Refusal, "not-approved"):
                collector.verify_stopped_previous_worker("deploy", {})
            with patch.dict(properties, {"ActiveState": "failed", "SubState": "failed", "Result": "exit-code"}):
                collector.verify_stopped_previous_worker("rollback", {})
                with self.assertRaisesRegex(collector.Refusal, "worker-state"):
                    collector.verify_stopped_previous_worker("deploy", scope)
            run.side_effect = ["1002", "0\n1002"]
            with self.assertRaisesRegex(collector.Refusal, "worker-process"):
                collector.verify_stopped_previous_worker("deploy", scope)
            barrier.side_effect = collector.Refusal("database-submission-fence-unverified")
            run.side_effect = ["1002", "0"]
            with self.assertRaisesRegex(collector.Refusal, "database-submission-fence-unverified"):
                collector.verify_stopped_previous_worker("deploy", scope)
            with (patch.object(Path, "exists", return_value=True),
                  patch.object(Path, "read_text", return_value="populated 1\nfrozen 0\n"),
                  self.assertRaisesRegex(collector.Refusal, "worker-cgroup")):
                collector.verify_stopped_previous_worker("rollback", {})

    def test_candidate_worker_reports_the_observed_sealed_state(self):
        properties = {"InvocationID": "a" * 32, "WorkingDirectory": collector.NEW_ROOT, "ActiveState": "active"}
        entry = {"msg": "Worker maintenance supervision state", "phase": "maintenance",
                 "observed": True, "sealed": True, "redisDenied": False}
        with (patch.object(collector, "unit_property", side_effect=lambda _, key: properties[key]),
              patch.object(collector, "run", side_effect=lambda *_: json.dumps(entry))):
            collector.verify_candidate_worker_maintenance()
            for key, value in (("phase", "normal"), ("observed", False), ("sealed", False), ("redisDenied", True)):
                with self.subTest(key=key), patch.dict(entry, {key: value}), self.assertRaises(collector.Refusal):
                    collector.verify_candidate_worker_maintenance()

    def test_durable_dispatch_requires_all_tables_closed_and_settled(self):
        empty = {"closed_admission": 1, "unsettled_intents": 0, "scheduled_dispatch": 0}
        with patch.object(collector, "postgres", side_effect=[{"durable_tables": 3}, empty]):
            self.assertEqual(collector.require_dispatch_settled(), empty)
        with patch.object(collector, "postgres", return_value={"durable_tables": 1}):
            with self.assertRaisesRegex(collector.Refusal, "incomplete-durable-dispatch-schema"):
                collector.require_dispatch_settled()
        with patch.object(collector, "postgres", side_effect=[{"durable_tables": 3}, {**empty, "scheduled_dispatch": 1}]):
            with self.assertRaisesRegex(collector.Refusal, "durable-admission-or-dispatch-unsettled"):
                collector.require_dispatch_settled()

    def test_rehearsal_firewall_probe_accepts_stopped_units_during_resume_and_rollback(self):
        for mode in collector.MODES:
            with (self.subTest(mode=mode), patch.object(collector, "rehearsal_run_id", return_value="123"),
                  patch.object(collector, "verify_service_network_and_identities",
                               side_effect=collector.Refusal("fixture verification reached")) as verify,
                  self.assertRaisesRegex(collector.Refusal, "fixture verification reached")):
                collector.firewall_check(mode)
            verify.assert_called_once_with(allow_stopped=mode in {"recover-migration", "resume", "rollback"},
                                           stopped_worker=False)

    def test_phase6_preflight_and_deploy_evidence_bind_the_approved_observation(self):
        scope = {"reference": "fixture", "previous_worker_stopped": True,
                 "expected_workloads": {"deployments": 0}, "redis_auth": "fixture-secret"}
        with patch.object(collector, "PHASE6", True):
            for mode in ("preflight", "deploy"):
                binding = collector.evidence_binding(mode, scope)
                record = collector.evidence(GATE, mode, IDENTITY, "fixture", NOW, binding)
                self.assertEqual(collector.evidence_binding(mode, dict(scope, redis_auth="rotated")), binding)
                for change in ({"previous_worker_stopped": False}, {"expected_workloads": {"deployments": 1}}):
                    with self.assertRaisesRegex(collector.Refusal, "conflicting-evidence"):
                        collector.validate_record(record, GATE, mode, IDENTITY, NOW,
                                                  collector.evidence_binding(mode, dict(scope, **change)))

    def record(self):
        return collector.evidence(GATE, MODE, IDENTITY, "review-1", NOW)

    def test_schema_and_bindings(self):
        record = self.record()
        collector.validate_record(record, GATE, MODE, IDENTITY, NOW)
        for key, bad in (
            ("gate", "recovery-drain"), ("mode", "rollback"), ("old_sha", "0" * 40),
            ("new_sha", "0" * 40), ("boot_id", ""), ("docker_invocation", ""),
            ("firewall_invocation", ""), ("observed_at", True), ("observed_at", NOW + 1),
            ("observed_at", NOW - 121), ("source", "operator-attestation"), ("verdict", "fail"),
            ("reference", "private details"), ("secret", "hidden"),
        ):
            with self.subTest(key=key), self.assertRaises(collector.Refusal):
                collector.validate_record({**record, key: bad}, GATE, MODE, IDENTITY, NOW)
        with self.assertRaises(collector.Refusal):
            collector.unique_dict([("verdict", "fail"), ("verdict", "pass")])

    def test_stopped_phase6_units_still_require_matching_application_dependency_targets(self):
        migration = dict(port=5432, database="fixture", database_oid=123, system_identifier=456,
                         api_db_role="api", worker_db_role="worker")
        observer = dict(host="127.0.0.1", port="5432", dbname="fixture", user="reader")
        scope = dict(redis_port=6379, redis_db=0, redis_prefix="fixture", redis_username="reader")
        configured = dict(DATABASE_URL="postgresql://api:secret@127.0.0.1/fixture?schema=public",
                          REDIS_URL="redis://reader:secret@127.0.0.1/0", QUEUE_PREFIX="fixture")
        properties = {"ActiveState": "inactive", "MainPID": "0", "NeedDaemonReload": "no", "InvocationID": "c" * 32}

        def unit_values(unit):
            if unit == "cloudpilot-worker.service":
                return {**configured, "DATABASE_URL": configured["DATABASE_URL"].replace("//api:", "//worker:")}
            return configured

        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "secure_json", return_value=migration),
              patch.object(collector, "postgres_target", return_value=observer),
              patch.object(collector, "unit_property", side_effect=lambda _, name: properties[name]),
              patch.object(collector, "unit_dependency_environment", side_effect=unit_values) as get_environment):
            binding = collector.recovery_binding("recover-migration", scope)
            self.assertRegex(binding, r"^[a-f0-9]{64}$")
            self.assertEqual([call.args[0] for call in get_environment.call_args_list],
                             ["cloudpilot-api.service", "cloudpilot-worker.service"])
            for field, other in (("host", "127.0.0.2"), ("port", "5433"), ("dbname", "other")):
                with self.subTest(field=field), patch.dict(observer, {field: other}):
                    with self.assertRaisesRegex(collector.Refusal, "^observer-migration-target-mismatch$"):
                        collector.recovery_binding("recover-migration", scope)
            for key, other, reason in (
                ("DATABASE_URL", "postgresql://api:secret@127.0.0.2/fixture", "database"),
                ("DATABASE_URL", "postgresql://api:secret@127.0.0.1:5433/fixture", "database"),
                ("DATABASE_URL", "postgresql://api:secret@127.0.0.1/other", "database"),
                ("DATABASE_URL", "postgresql://wrong:secret@127.0.0.1/fixture", "database"),
                ("DATABASE_URL", "postgresql://api:secret@127.0.0.1/fixture?host=%2Ftmp", "database"),
                ("REDIS_URL", "redis://127.0.0.2/0", "redis"),
                ("REDIS_URL", "redis://127.0.0.1:6380/0", "redis"),
                ("REDIS_URL", "redis://127.0.0.1/1", "redis"),
                ("QUEUE_PREFIX", "other", "redis"),
            ):
                with self.subTest(key=key, reason=reason), patch.dict(configured, {key: other}):
                    with self.assertRaisesRegex(collector.Refusal, f"^application-{reason}-target-mismatch$"):
                        collector.recovery_binding("recover-migration", scope)
            changed_secret = configured["REDIS_URL"].replace("secret", "another")
            with patch.dict(configured, {"REDIS_URL": changed_secret}):
                self.assertEqual(collector.recovery_binding("resume", scope), binding)

    def test_stopped_unit_dependency_environment_refuses_ambiguous_overrides(self):
        properties = {
            "Environment": {"type": "as", "data": ["QUEUE_PREFIX=fixture"]},
            "EnvironmentFiles": {"type": "a(sb)", "data": []},
            "PassEnvironment": {"type": "as", "data": []},
            "UnsetEnvironment": {"type": "as", "data": []},
            "PAMName": {"type": "s", "data": ""},
        }
        with patch.object(collector, "run", side_effect=lambda *_: json.dumps({"type": "a{sv}", "data": [properties]})):
            self.assertEqual(collector.unit_dependency_environment("cloudpilot-api.service"), {"QUEUE_PREFIX": "fixture"})
            for key, value in (("PassEnvironment", ["DATABASE_URL"]), ("UnsetEnvironment", ["QUEUE_PREFIX=fixture"]),
                               ("Environment", ["QUEUE_PREFIX=fixture", "QUEUE_PREFIX=other"]), ("PAMName", "test")):
                with self.subTest(key=key), patch.dict(properties[key], data=value):
                    with self.assertRaisesRegex(collector.Refusal, "^ambiguous-service-dependency-environment$"):
                        collector.unit_dependency_environment("cloudpilot-api.service")
            with patch.dict(properties["EnvironmentFiles"], data=[["/some/path/*.env", True]]):
                with self.assertRaisesRegex(collector.Refusal, "^invalid-service-environment-file$"):
                    collector.unit_dependency_environment("cloudpilot-api.service")

    def test_console_effective_flags_applies_approved_operational_overlays(self):
        new_root = "/home/ubuntu/cloudpilot-releases/new"
        ops_path = "/etc/cloudpilot/multitenant-hosting.env"
        policy = {
            "validate": lambda *_: ({"WORKLOAD_AUTO_PUBLISH_SINCE": "release-value",
                                     "WORKLOAD_DOMAIN": "example.com"}, {}),
            "worker_values": lambda _directory: {"WORKLOAD_AUTO_PUBLISH_SINCE": "release-value"},
            "approved_unit_overlays": lambda _role, _phase6: [ops_path],
            "unit_overlay_assignments": lambda paths, _role, _phase6: (
                {"WORKLOAD_AUTO_PUBLISH_SINCE": "ops-value"} if paths == [ops_path] else {}),
        }
        units = {
            "cloudpilot-api.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4321",
                "InvocationID": "a" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-worker.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4322",
                "InvocationID": "b" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-web.service": {
                "ActiveState": "inactive", "WorkingDirectory": new_root, "MainPID": "0",
                "InvocationID": "c" * 32, "NeedDaemonReload": "no"},
        }
        env_files = [["/etc/cloudpilot/release-phase6-x/api.env", False], [ops_path, False]]
        base = {
            "AWS_INVENTORY_ENABLED": "false", "AUTO_RECOVERY_ENABLED": "false",
            "MANUAL_RECOVERY_ENABLED": "false", "HEALTH_MONITORING_ENABLED": "false",
            "RUNTIME_TRUSTED_LOCAL_ONLY": "true", "BUILD_TRUSTED_LOCAL_ONLY": "true",
            "BUILD_TRUSTED_REPOSITORIES": "owner/pilot", "QUEUE_PREFIX": "fixture",
            "REDIS_URL": "redis://reader:secret@127.0.0.1:6379/0",
        }
        environ = {
            "4321": {**base, "WORKLOAD_AUTO_PUBLISH_SINCE": "ops-value",
                     "WORKLOAD_DOMAIN": "example.com",
                     "DATABASE_URL": "postgresql://api_role:pw@127.0.0.1:5432/fixture"},
            "4322": {**base, "WORKLOAD_AUTO_PUBLISH_SINCE": "ops-value",
                     "DATABASE_URL": "postgresql://worker_role:pw@127.0.0.1:5432/fixture"},
        }
        scope = {"approved_repositories": ["owner/pilot"], "redis_port": 6379,
                 "redis_db": 0, "redis_prefix": "fixture"}
        pg = {"port": "5432", "dbname": "fixture"}
        database = {"api_db_role": "api_role", "worker_db_role": "worker_role"}
        original = Path.read_bytes

        def environ_bytes(self):
            text = str(self).replace("\\", "/")
            if "/proc/" in text and text.endswith("/environ"):
                pid = text.split("/")[2]
                return b"".join(f"{key}={value}\x00".encode()
                                for key, value in environ[pid].items())
            return original(self)

        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "NEW_ROOT", new_root),
              patch.object(collector, "OLD_ROOT", "/home/ubuntu/CloudPilot"),
              patch.object(collector, "runpy") as runpy_module,
              patch.object(collector, "secure_json", return_value=database),
              patch.object(collector, "postgres_target", return_value=pg),
              patch.object(collector, "unit_property",
                           side_effect=lambda unit, name: units[unit][name]),
              patch.object(collector, "unit_environment_files", return_value=env_files),
              patch.object(Path, "read_bytes", environ_bytes)):
            runpy_module.run_path.side_effect = lambda path: (
                {"activations": lambda *_: {}, "previous_activations": lambda *_: {}} if "cloudpilot-release-features.py" in str(path) else policy)
            collector.console_effective_flags("resume", scope)
            environ["4321"]["WORKLOAD_AUTO_PUBLISH_SINCE"] = "release-value"
            with self.assertRaisesRegex(collector.Refusal,
                                        "^console-process-configuration-mismatch$"):
                collector.console_effective_flags("resume", scope)

    def test_console_effective_flags_honors_approved_feature_activations(self):
        new_root = "/home/ubuntu/cloudpilot-releases/new"
        policy = {
            "validate": lambda *_: ({}, {}),
            "worker_values": lambda _directory: {},
            "approved_unit_overlays": lambda *_: [],
            "unit_overlay_assignments": lambda *_: {},
        }
        approved = {"api": {"MANUAL_RECOVERY_ENABLED": "true"},
                    "worker": {"MANUAL_RECOVERY_ENABLED": "true",
                               "HEALTH_MONITORING_ENABLED": "true"}}
        units = {
            "cloudpilot-api.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4321",
                "InvocationID": "a" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-worker.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4322",
                "InvocationID": "b" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-web.service": {
                "ActiveState": "inactive", "WorkingDirectory": new_root, "MainPID": "0",
                "InvocationID": "c" * 32, "NeedDaemonReload": "no"},
        }
        base = {
            "AWS_INVENTORY_ENABLED": "false", "AUTO_RECOVERY_ENABLED": "false",
            "MANUAL_RECOVERY_ENABLED": "true", "HEALTH_MONITORING_ENABLED": "false",
            "RUNTIME_TRUSTED_LOCAL_ONLY": "true", "BUILD_TRUSTED_LOCAL_ONLY": "true",
            "BUILD_TRUSTED_REPOSITORIES": "owner/pilot", "QUEUE_PREFIX": "fixture",
            "REDIS_URL": "redis://reader:secret@127.0.0.1:6379/0",
            "DATABASE_URL": "postgresql://api_role:pw@127.0.0.1:5432/fixture",
        }
        environ = {
            "4321": dict(base),
            "4322": {**base, "HEALTH_MONITORING_ENABLED": "true",
                     "DATABASE_URL": "postgresql://worker_role:pw@127.0.0.1:5432/fixture"},
        }
        scope = {"approved_repositories": ["owner/pilot"], "redis_port": 6379,
                 "redis_db": 0, "redis_prefix": "fixture"}
        pg = {"port": "5432", "dbname": "fixture"}
        database = {"api_db_role": "api_role", "worker_db_role": "worker_role"}
        original = Path.read_bytes

        def environ_bytes(self):
            text = str(self).replace("\\", "/")
            if "/proc/" in text and text.endswith("/environ"):
                pid = text.split("/")[2]
                return b"".join(f"{key}={value}\x00".encode()
                                for key, value in environ[pid].items())
            return original(self)

        def run_path(path):
            if "cloudpilot-release-features.py" in str(path):
                return {
                    "activations": lambda *_: approved,
                    "previous_activations": lambda *_: approved,
                }
            return policy

        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "NEW_ROOT", new_root),
              patch.object(collector, "OLD_ROOT", "/home/ubuntu/CloudPilot"),
              patch.object(collector, "runpy") as runpy_module,
              patch.object(collector, "secure_json", return_value=database),
              patch.object(collector, "postgres_target", return_value=pg),
              patch.object(collector, "unit_property",
                           side_effect=lambda unit, name: units[unit][name]),
              patch.object(collector, "unit_environment_files", return_value=[]),
              patch.object(Path, "read_bytes", environ_bytes)):
            runpy_module.run_path.side_effect = run_path
            collector.console_effective_flags("resume", scope)
            environ["4322"]["AUTO_RECOVERY_ENABLED"] = "true"
            with self.assertRaisesRegex(collector.Refusal,
                                        "^unsafe-effective-feature-policy$"):
                collector.console_effective_flags("resume", scope)
            environ["4322"]["AUTO_RECOVERY_ENABLED"] = "false"
            environ["4321"]["MANUAL_RECOVERY_ENABLED"] = "false"
            with self.assertRaisesRegex(collector.Refusal,
                                        "^unsafe-effective-feature-policy$"):
                collector.console_effective_flags("resume", scope)


    def test_console_effective_flags_boot_recovery_transition(self):
        new_root = "/home/ubuntu/cloudpilot-releases/new"
        policy = {
            "validate": lambda *_: ({}, {}),
            "worker_values": lambda _directory: {},
            "approved_unit_overlays": lambda *_: [],
            "unit_overlay_assignments": lambda *_: {},
        }
        approved = {"api": {"MANUAL_RECOVERY_ENABLED": "true"},
                    "worker": {"MANUAL_RECOVERY_ENABLED": "true",
                               "HEALTH_MONITORING_ENABLED": "true",
                               "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED": "true"}}
        units = {
            "cloudpilot-api.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4321",
                "InvocationID": "a" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-worker.service": {
                "ActiveState": "active", "WorkingDirectory": new_root, "MainPID": "4322",
                "InvocationID": "b" * 32, "NeedDaemonReload": "no"},
            "cloudpilot-web.service": {
                "ActiveState": "inactive", "WorkingDirectory": new_root, "MainPID": "0",
                "InvocationID": "c" * 32, "NeedDaemonReload": "no"},
        }
        base = {
            "AWS_INVENTORY_ENABLED": "false", "AUTO_RECOVERY_ENABLED": "false",
            "MANUAL_RECOVERY_ENABLED": "true", "HEALTH_MONITORING_ENABLED": "false",
            "RUNTIME_TRUSTED_LOCAL_ONLY": "true", "BUILD_TRUSTED_LOCAL_ONLY": "true",
            "BUILD_TRUSTED_REPOSITORIES": "owner/pilot", "QUEUE_PREFIX": "fixture",
            "REDIS_URL": "redis://reader:secret@127.0.0.1:6379/0",
            "DATABASE_URL": "postgresql://api_role:pw@127.0.0.1:5432/fixture",
        }
        environ = {
            "4321": dict(base),
            "4322": {**base, "HEALTH_MONITORING_ENABLED": "true",
                     "DATABASE_URL": "postgresql://worker_role:pw@127.0.0.1:5432/fixture"},
        }
        scope = {"approved_repositories": ["owner/pilot"], "redis_port": 6379,
                 "redis_db": 0, "redis_prefix": "fixture"}
        pg = {"port": "5432", "dbname": "fixture"}
        database = {"api_db_role": "api_role", "worker_db_role": "worker_role"}
        original = Path.read_bytes

        def environ_bytes(self):
            text = str(self).replace("\\", "/")
            if "/proc/" in text and text.endswith("/environ"):
                pid = text.split("/")[2]
                return b"".join(f"{key}={value}\x00".encode()
                                for key, value in environ[pid].items())
            return original(self)

        def run_path(path):
            if "cloudpilot-release-features.py" in str(path):
                return {
                    "activations": lambda *_: approved,
                    "previous_activations": lambda *_: {
                        role: {
                            flag: value for flag, value in flags.items()
                            if flag != "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"
                        }
                        for role, flags in approved.items()
                    },
                }
            return policy

        with (patch.object(collector, "PHASE6", True),
              patch.object(collector, "NEW_ROOT", new_root),
              patch.object(collector, "OLD_ROOT", "/home/ubuntu/CloudPilot"),
              patch.object(collector, "runpy") as runpy_module,
              patch.object(collector, "secure_json", return_value=database),
              patch.object(collector, "postgres_target", return_value=pg),
              patch.object(collector, "unit_property",
                           side_effect=lambda unit, name: units[unit][name]),
              patch.object(collector, "unit_environment_files", return_value=[]),
              patch.object(Path, "read_bytes", environ_bytes)):
            runpy_module.run_path.side_effect = run_path
            environ["4322"]["INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"] = "true"
            collector.console_effective_flags("resume", scope)

            units["cloudpilot-worker.service"]["WorkingDirectory"] = "/home/ubuntu/CloudPilot"
            environ["4322"].pop("INFRASTRUCTURE_BOOT_RECOVERY_ENABLED")

            with self.assertRaisesRegex(
                collector.Refusal, "^unapproved-unit-configuration$"
            ):
                collector.console_effective_flags("resume", scope)

            collector.console_effective_flags("rollback", scope)

            environ["4322"]["INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"] = "true"
            with self.assertRaisesRegex(
                collector.Refusal, "^unsafe-effective-feature-policy$"
            ):
                collector.console_effective_flags("rollback", scope)

            environ["4322"].pop("INFRASTRUCTURE_BOOT_RECOVERY_ENABLED")
            for unit in units.values():
                unit["WorkingDirectory"] = "/home/ubuntu/CloudPilot"

            units["cloudpilot-web.service"]["ActiveState"] = "active"
            units["cloudpilot-web.service"]["MainPID"] = "4323"
            environ["4323"] = {
                "PERSONA_ASSISTANT_READ_ONLY": "false",
            }

            collector.console_effective_flags("preflight", scope)
            collector.console_effective_flags("deploy", scope)

            environ["4322"]["INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"] = "true"
            for mode in ("preflight", "deploy"):
                with self.assertRaisesRegex(
                    collector.Refusal, "^unsafe-effective-feature-policy$"
                ):
                    collector.console_effective_flags(mode, scope)


    @unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "Linux root required")
    def test_atomic_write_conflicts_and_unsafe_targets(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(collector.time, "time", return_value=NOW):
            root = Path(directory)
            target = root / f"{GATE}.json"
            record = self.record()
            with patch.object(collector.os, "replace", side_effect=OSError):
                with self.assertRaises(OSError):
                    collector.publish(root, record, IDENTITY)
            self.assertEqual(list(root.iterdir()), [])
            collector.publish(root, record, IDENTITY)
            self.assertEqual(collector.secure_json(target), record)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(collector.Refusal):
                collector.publish(root, dict(record, reference="conflicting"), IDENTITY)
            target.chmod(0o644)
            with self.assertRaises(collector.Refusal):
                collector.publish(root, record, IDENTITY)
            target.chmod(0o600)
            os.chown(target, 65534, 65534)
            with self.assertRaises(collector.Refusal):
                collector.publish(root, record, IDENTITY)
            target.unlink()
            target.symlink_to(root / "unrelated")
            with self.assertRaises(OSError):
                collector.publish(root, record, IDENTITY)
            self.assertTrue(target.is_symlink())
            root.chmod(0o755)
            with self.assertRaises(collector.Refusal):
                collector.publish(root, record, IDENTITY)

    def test_missing_flags_and_unverified_barrier_refused(self):
        for gate in ("effective-flags", "submission-barrier"):
            with patch.object(collector.os, "geteuid", return_value=0, create=True), patch.object(collector, "publish") as write:
                with self.assertRaisesRegex(collector.Refusal, "authoritative-observer-unavailable"):
                    collector.collect("deploy", gate, True)
                write.assert_not_called()

    def test_queue_observer_protocol_and_missing_keyspace(self):
        scope = dict(redis_port=6379, redis_db=1, redis_prefix="fixture", redis_username="reader", redis_auth="private")
        size = len(collector.STATES) + 1
        response = [n for _ in collector.QUEUES for n in [1] + [0] * (size - 1)]
        def reply():
            return "\n".join(['"reader"', '"OK"', '["master",0,[]]', '"OK"'] + ['"QUEUED"'] * len(response) + [json.dumps(response)])
        with patch.object(collector, "run", side_effect=lambda *_: reply()) as run:
            self.assertEqual(len(collector.queue_counts(scope)), 30)
            self.assertIn("LLEN fixture:deployment:wait", run.call_args.args[1])
            self.assertNotIn("private", " ".join(run.call_args.args[0]))
            response[0] = 0
            with self.assertRaisesRegex(collector.Refusal, "missing-queue-metadata"):
                collector.queue_counts(scope)

    def test_nonempty_queue_and_unstable_pair_refused(self):
        for first, second, reason in (
            ({"deployment.active": 1}, {}, "queue-not-drained"),
            ({"deployment.active": 0}, {"deployment.active": 1}, "unstable-drain-observation"),
        ):
            with patch.object(collector.os, "geteuid", return_value=0, create=True), \
                 patch.object(collector, "scope_identity", return_value=IDENTITY), \
                 patch.object(collector, "load_scope", return_value={"interval_seconds": 1}), \
                 patch.object(collector.time, "sleep"), \
                 patch.object(collector, "queue_counts", side_effect=[first, second]), \
                 patch.object(collector, "publish") as write:
                with self.assertRaisesRegex(collector.Refusal, reason):
                    collector.collect("deploy", GATE, True)
                write.assert_not_called()

    def test_database_statuses_outbox_and_leases(self):
        scope = {"expected_workloads": dict.fromkeys(list(collector.DB_TABLES)[:4], 0)}
        counts = {f"{table}.leases": 0 for table, spec in collector.DB_TABLES.items() if len(spec) > 1}
        with patch.object(collector, "postgres", return_value=counts) as query:
            self.assertEqual(collector.database_counts(scope), counts)
            self.assertIn("deployment_log_notification_outbox", query.call_args.args[0])
            for key in ("deployments.leases", "deployment_outbox_events.status.PUBLISHING",
                        "deployment_log_notification_outbox.status.DEAD"):
                with self.subTest(key=key), self.assertRaises(collector.Refusal):
                    counts[key] = 1
                    try:
                        collector.database_counts(scope)
                    finally:
                        counts.pop(key)
                        if key.endswith(".leases"):
                            counts[key] = 0

    def test_recovery_leases_and_requests(self):
        counts = {"deployment_recovery_attempts.leases": 0, "deployment_health_states.leases": 0}
        with patch.object(collector, "postgres", return_value=counts):
            self.assertEqual(collector.recovery_counts({}), counts)
            counts["deployment_recovery_attempts.status.REQUESTED"] = 1
            with self.assertRaisesRegex(collector.Refusal, "active-or-unknown-recovery"):
                collector.recovery_counts({})
            counts["deployment_health_states.leases"] = 1
            with self.assertRaisesRegex(collector.Refusal, "recovery-leases-present"):
                collector.recovery_counts({})

    def test_firewall_policy_mismatch(self):
        document = {"nftables": [{"table": {"family": "inet", "name": "cloudpilot_metadata"}}]}
        with self.assertRaisesRegex(collector.Refusal, "firewall-policy-mismatch"):
            collector.nft_policy(document, 2001)

    def test_production_firewall_evidence_remains_fail_closed(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(collector.Refusal, "firewall-topology-review-required"):
                collector.firewall_check()

    @unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "Linux root required")
    def test_rehearsal_paths_are_run_scoped_and_marker_bound(self):
        run_id = "12345"
        boot_id = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        with tempfile.TemporaryDirectory() as directory:
            marker_root = Path(directory)
            marker = marker_root / f"cloudpilot-release-rehearsal-{run_id}"
            marker.write_text(f"{run_id} {boot_id}\n", encoding="ascii")
            marker.chmod(0o600)
            environment = {"RUNNER_ENVIRONMENT": "github-hosted", "GITHUB_ACTIONS": "true",
                           "GITHUB_RUN_ID": run_id}
            with patch.dict(os.environ, environment, clear=True), \
                 patch.object(collector, "REHEARSAL_MARKER", marker_root):
                self.assertEqual(collector.evidence_directory(),
                                 Path(f"/var/lib/cloudpilot-release-rehearsal-evidence-{run_id}"))
                self.assertEqual(collector.scope_path(),
                                 Path(f"/etc/cloudpilot/release-rehearsal-{run_id}-observers.json"))
                self.assertNotEqual(collector.evidence_directory(), collector.DIRECTORY)
                marker.write_text("wrong run\n", encoding="ascii")
                with self.assertRaisesRegex(collector.Refusal, "invalid-rehearsal-context"):
                    collector.evidence_directory()

    def test_nft_hook_order_rejects_unreviewed_preemption(self):
        ruleset = {"nftables": [
            {"chain": {"family": "ip", "table": "filter", "name": "FORWARD",
                       "hook": "forward", "prio": 0}},
            {"chain": {"family": "ip", "table": "filter", "name": "OUTPUT",
                       "hook": "output", "prio": 0}},
        ]}
        collector.nft_hook_reachability(ruleset)
        earlier = {"nftables": [*ruleset["nftables"], {
            "chain": {"family": "ip", "table": "raw", "name": "OUTPUT",
                      "hook": "output", "prio": -10},
        }]}
        with self.assertRaisesRegex(collector.Refusal, "firewall-hook-order-unverified"):
            collector.nft_hook_reachability(earlier)
        with self.assertRaisesRegex(collector.Refusal, "firewall-flowtable-unreviewed"):
            collector.nft_hook_reachability({"nftables": [{"flowtable": {}}]})

    def test_docker_forwarding_order_and_default_policy(self):
        rules = """*filter
:FORWARD DROP [0:0]
:DOCKER-USER - [0:0]
-A FORWARD -j DOCKER-USER
-A FORWARD -j DOCKER-FORWARD
[3:120] -A DOCKER-USER -d 169.254.169.254/32 -j DROP
[7:280] -A DOCKER-USER -j RETURN
COMMIT
"""
        self.assertEqual(collector.docker_forwarding(rules), 7)
        for invalid in (
            rules.replace(":FORWARD DROP", ":FORWARD ACCEPT"),
            rules.replace("-A DOCKER-USER -d 169.254.169.254/32 -j DROP",
                          "-A DOCKER-USER -j RETURN\n-A DOCKER-USER -d 169.254.169.254/32 -j DROP"),
            rules.replace("-A FORWARD -j DOCKER-USER", "-A FORWARD -j ACCEPT"),
        ):
            with self.assertRaisesRegex(collector.Refusal, "docker-forwarding-order-unverified"):
                collector.docker_forwarding(invalid)

    def test_docker_nat_is_loopback_scoped_and_matches_live_container(self):
        rules = """*nat
:PREROUTING ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:POSTROUTING ACCEPT [0:0]
:DOCKER - [0:0]
-A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER
-A OUTPUT ! -d 127.0.0.0/8 -m addrtype --dst-type LOCAL -j DOCKER
-A POSTROUTING -s 172.18.0.0/16 ! -o docker0 -j MASQUERADE
-A DOCKER ! -i docker0 -p tcp -m tcp -d 127.0.0.1/32 --dport 55432 -j DNAT --to-destination 172.18.0.2:5432
COMMIT
"""
        collector.docker_nat_topology(
            rules, "172.18.0.0/16", {55432: ("172.18.0.2", 5432)})
        with self.assertRaisesRegex(collector.Refusal, "docker-nat-port-unverified"):
            collector.docker_nat_topology(
                rules.replace("-d 127.0.0.1/32 ", ""), "172.18.0.0/16",
                {55432: ("172.18.0.2", 5432)})

    def test_observer_failures_and_timeouts_are_sanitized(self):
        for error, reason in (
            (subprocess.TimeoutExpired("fixture", 8, output="secret"), "observer-timeout"),
            (subprocess.CalledProcessError(1, "fixture", output="secret"), "observer-command-failed"),
        ):
            with patch.object(collector.subprocess, "run", side_effect=error):
                with self.assertRaisesRegex(collector.Refusal, f"^{reason}$"):
                    collector.run(["fixture"])


@unittest.skipUnless(os.environ.get("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes",
                     "requires disposable PostgreSQL and Redis CI services")
class DisposableServiceTests(unittest.TestCase):
    def test_read_only_redis_observer(self):
        port = os.environ["FIXTURE_REDIS_PORT"]
        arguments = ["redis-cli", "-h", "127.0.0.1", "-p", port]
        setup = [
            "ACL SETUSER cloudpilot-reader on >fixture-pass ~offline:* "
            "-@all +select +multi +exec +exists +llen +zcard +ping +role +acl|whoami",
            *[f"HSET offline:{name}:meta version fixture" for name in collector.QUEUES],
        ]
        subprocess.run(arguments, input="\n".join(setup) + "\n", text=True,
                       capture_output=True, check=True, timeout=5)
        scope = dict(redis_port=int(port), redis_db=0, redis_prefix="offline",
                     redis_username="cloudpilot-reader", redis_auth="fixture-pass")
        self.assertEqual(set(collector.queue_counts(scope).values()), {0})
        with self.assertRaises(collector.Refusal):
            collector.queue_counts(dict(scope, redis_auth="wrong-password"))
        subprocess.run([*arguments, "LPUSH", "offline:diagnostic:paused", "fixture"],
                       capture_output=True, check=True, timeout=5)
        self.assertEqual(collector.queue_counts(scope)["diagnostic.paused"], 1)

    def test_read_only_postgres_observers(self):
        port = os.environ["FIXTURE_POSTGRES_PORT"]
        environment = dict(os.environ, PGPASSWORD="fixture-admin")
        args = ["psql", "-X", "-w", "-h", "127.0.0.1", "-p", port, "-U", "postgres", "-d", "fixture",
                "-v", "ON_ERROR_STOP=1"]
        def execute(sql):
            return subprocess.run([*args, "-qAt", "-F", "|"], env=environment, input=sql, text=True,
                                  capture_output=True, check=True, timeout=5).stdout.strip()
        tables = {**collector.DB_TABLES,
                  collector.RECOVERY_TABLE: ("", "leaseOwnerId", "leaseToken", "leaseExpiresAt"),
                  "deployment_health_states": ("", "leaseOwnerId", "leaseToken", "leaseExpiresAt")}
        queries = ["CREATE ROLE cloudpilot_reader LOGIN PASSWORD 'fixture-pass';"]
        for table, (_, *columns) in tables.items():
            definitions = ["status text NOT NULL", *[f'"{column}" text' for column in columns]]
            queries.append(f"CREATE TABLE public.{table} ({', '.join(definitions)});")
        queries.append("GRANT SELECT ON ALL TABLES IN SCHEMA public TO cloudpilot_reader;")
        execute("\n".join(queries))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            service = root / "service"
            service.write_text("[cloudpilot-release-observer]\nhost=127.0.0.1\n"
                               f"port={port}\ndbname=fixture\nuser=cloudpilot_reader\n")
            password = root / "pass"
            password.write_text(f"127.0.0.1:{port}:fixture:cloudpilot_reader:fixture-pass\n")
            service.chmod(0o600)
            password.chmod(0o600)
            with patch.object(collector, "PG_SERVICE", service), patch.object(collector, "PG_PASS", password):
                scope = {"expected_workloads": dict.fromkeys(list(collector.DB_TABLES)[:4], 0)}
                self.assertEqual(set(collector.database_counts(scope).values()), {0})
                self.assertEqual(set(collector.recovery_counts({}).values()), {0})
                database_oid, system_identifier = map(int, execute(
                    "SELECT oid, (SELECT system_identifier FROM pg_control_system()) "
                    "FROM pg_database WHERE datname=current_database();").split("|"))
                migration = dict(port=int(port), database="fixture", database_oid=database_oid,
                                 system_identifier=system_identifier, api_db_role="api", worker_db_role="worker")
                with patch.object(collector, "PHASE6", True), patch.object(collector, "secure_json", return_value=migration):
                    execute("REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC;")
                    with self.assertRaisesRegex(collector.Refusal, "^observer-command-failed$"):
                        collector.postgres("SELECT 'connected', 1;")
                    execute("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO cloudpilot_reader;")
                    self.assertEqual(collector.postgres("SELECT 'connected', 1;"), {"connected": 1})
                    for key in ("database_oid", "system_identifier"):
                        with self.subTest(key=key), patch.dict(migration, {key: migration[key] + 1}):
                            with self.assertRaisesRegex(collector.Refusal, "^observer-database-identity-mismatch$"):
                                collector.postgres("SELECT 'connected', 1;")
                execute("INSERT INTO deployment_recovery_attempts (status) VALUES ('RUNNING');"
                        "INSERT INTO deployment_outbox_events (status) VALUES ('PENDING');")
                with self.assertRaisesRegex(collector.Refusal, "active-or-unknown-recovery"):
                    collector.recovery_counts({})
                with self.assertRaisesRegex(collector.Refusal, "unexpected-database-status"):
                    collector.database_counts(scope)


@unittest.skipUnless(os.environ.get("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes" and os.environ.get("FIXTURE_POSTGRES_PORT"),
                     "requires an explicitly disposable PostgreSQL server")
class DisposableRetentionTests(unittest.TestCase):
    def test_phase6_retained_cohort_on_postgresql(self):
        port = os.environ["FIXTURE_POSTGRES_PORT"]
        client = os.environ.get("FIXTURE_PSQL", "psql")
        db = "retention_fixture"
        fixture_user = "retention_reader"
        runtime_columns = """
 id uuid, "deploymentId" uuid, "projectId" uuid, "workspaceId" uuid, "readyAt" timestamptz,
 "hostBindingAddress" text, "hostPort" integer, "containerId" text, "imageId" text,
 "runtimeAttempt" integer, "containerPort" integer, "networkName" text, "buildId" uuid
"""
        def execute(sql, database=db):
            result = subprocess.run([client, "-XwqAt", "-F", "|", "-v", "ON_ERROR_STOP=1",
                                     "-h", "127.0.0.1", "-p", port, "-U", "postgres", "-d", database],
                                    env=dict(os.environ, PGPASSWORD="fixture-admin"), input=sql, text=True,
                                    capture_output=True, check=True, timeout=10)
            return result.stdout.strip()

        execute(f"CREATE ROLE {fixture_user} LOGIN PASSWORD 'fixture-retention';", "postgres")
        self.addCleanup(execute, f"DROP ROLE {fixture_user};", "postgres")
        execute(f"CREATE DATABASE {db}", "postgres")
        self.addCleanup(execute, f"DROP DATABASE {db};", "postgres")
        tables = []
        for table, (_, *columns) in collector.DB_TABLES.items():
            fields = [f'"{column}" {"uuid" if column.endswith("Token") else "timestamptz"}' for column in columns]
            extras = {"deployments": 'id uuid, "projectId" uuid, "workspaceId" uuid',
                      "deployment_builds": 'id uuid, "deploymentId" uuid, "projectId" uuid, "workspaceId" uuid, "imageId" text',
                      "deployment_runtime_instances": runtime_columns}.get(table)
            tables.append(f"CREATE TABLE public.{table} ({', '.join(['status text NOT NULL', *fields] + ([extras] if extras else []))});")
        execute("\n".join(tables) + f"""
CREATE TABLE public.projects (id uuid, "workspaceId" uuid);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO {fixture_user};
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {fixture_user};
INSERT INTO public.projects VALUES ('{PROJECT}', '{WORKSPACE}');
INSERT INTO public.deployments (status, id, "projectId", "workspaceId")
 VALUES ('RUNNING', '{DEPLOYMENT}', '{PROJECT}', '{WORKSPACE}');
INSERT INTO public.deployment_builds (status, id, "deploymentId", "projectId", "workspaceId", "imageId")
 VALUES ('SUCCEEDED', '{BUILD}', '{DEPLOYMENT}', '{PROJECT}', '{WORKSPACE}', 'sha256:{"b" * 64}');
INSERT INTO public.deployment_source_preparations (status) VALUES ('READY');
""")
        database_oid, system_identifier = map(int, execute(
            "SELECT oid, (SELECT system_identifier FROM pg_control_system()) "
            "FROM pg_database WHERE datname=current_database();").split("|"))
        scope = retention_scope()
        runtime = scope["isolated_retention"]["runtimes"][0]
        insert = f"""
INSERT INTO public.deployment_runtime_instances
(status, id, "deploymentId", "projectId", "workspaceId", "readyAt", "hostBindingAddress", "hostPort", "containerId",
 "imageId", "runtimeAttempt", "containerPort", "networkName", "buildId")
VALUES ('RUNNING', '{RUNTIME}', '{DEPLOYMENT}', '{PROJECT}', '{WORKSPACE}', now(), '172.31.14.213',
        32768, '{runtime["container_id"]}', '{runtime["image_id"]}', 1, 3000, 'cloudpilot-net-{PROJECT}', '{BUILD}');
"""
        execute(insert)
        def run(args, sql, environment, **kwargs):
            result = subprocess.run([client, *args[1:]], input=sql, text=True, capture_output=True,
                                    env={**os.environ, **environment, "PGPASSWORD": "fixture-retention"},
                                    timeout=kwargs.get("deadline", 8))
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout.strip()

        with (patch.object(collector, "PHASE6", True), patch.object(collector, "run", side_effect=run),
              patch.object(collector, "postgres_target", return_value={
                  "port": port, "dbname": db, "user": fixture_user, "host": "127.0.0.1"}),
              patch.object(collector, "migration_target", return_value={
                  "database": db, "database_oid": database_oid, "system_identifier": system_identifier})):
            self.assertEqual(collector.database_counts(scope)["retained_runtimes"], 1)
            for assignment in (
                '"hostBindingAddress" = \'172.31.14.214\'', '"hostBindingAddress" = \'8.8.8.8\'',
                '"hostBindingAddress" = \'0.0.0.0\'', '"hostBindingAddress" = \'127.0.0.1\'',
                '"hostPort" = 65536', '"hostPort" = 19999', '"hostPort" = 32769', '"readyAt" = NULL',
                f'''"containerId" = '{"e" * 64}' ''', f'''"imageId" = 'sha256:{"e" * 64}' ''',
                f'''"workspaceId" = '{PROJECT}' ''', f'''"projectId" = '{WORKSPACE}' ''',
                f'''"deploymentId" = '{RUNTIME}' ''', '"runtimeAttempt" = 2', '"containerPort" = 3001',
                '"networkName" = \'different\'',
            ):
                with self.subTest(assignment=assignment):
                    execute(f"UPDATE public.deployment_runtime_instances SET {assignment}")
                    with self.assertRaisesRegex(collector.Refusal, "unapproved-running-workload"):
                        collector.database_counts(scope)
                    execute("DELETE FROM public.deployment_runtime_instances;" + insert)
            for mutation, cleanup, reason in (
                (f"""UPDATE public.deployment_runtime_instances SET "executionLeaseToken" = '{RUNTIME}'""",
                 'UPDATE public.deployment_runtime_instances SET "executionLeaseToken" = NULL', "database-leases-present"),
                ('''UPDATE public.deployments SET "executionLeaseExpiresAt" = now()''',
                 'UPDATE public.deployments SET "executionLeaseExpiresAt" = NULL', "database-leases-present"),
                (f"""INSERT INTO public.deployments (status, id) VALUES ('RUNNING', '{RUNTIME}')""",
                 f"DELETE FROM public.deployments WHERE id = '{RUNTIME}'", "unapproved-running-workload"),
                (insert.replace(RUNTIME, DEPLOYMENT),
                 f"DELETE FROM public.deployment_runtime_instances WHERE id = '{DEPLOYMENT}'",
                 "unapproved-running-workload"),
                ("INSERT INTO public.deployment_builds (status) VALUES ('FAILED')",
                 "DELETE FROM public.deployment_builds WHERE status = 'FAILED'", "workload-cohort-mismatch"),
                ("DELETE FROM public.projects", f"INSERT INTO public.projects VALUES ('{PROJECT}', '{WORKSPACE}')",
                 "unapproved-running-workload"),
                ('''UPDATE public.deployment_builds SET "imageId" = 'different' ''',
                 f'''UPDATE public.deployment_builds SET "imageId" = '{runtime["image_id"]}' ''',
                 "unapproved-running-workload"),
            ):
                with self.subTest(reason=reason, mutation=mutation):
                    execute(mutation)
                    with self.assertRaisesRegex(collector.Refusal, reason):
                        collector.database_counts(scope)
                    execute(cleanup)
            execute("""UPDATE public.deployment_runtime_instances SET "hostBindingAddress" = '127.0.0.1'""")
            local = {k: v for k, v in scope.items() if k not in ("isolated_retention", "backend_transport")}
            with patch.object(collector, "observe_loopback_retention", return_value="a" * 64) as observe:
                self.assertEqual(collector.database_counts(local)["retained_runtimes"], 1)
                self.assertEqual(observe.call_args.args[0][0]["containerId"], runtime["container_id"])
                execute(insert.replace(RUNTIME, DEPLOYMENT).replace("172.31.14.213", "127.0.0.1")
                        .replace(runtime["container_id"], "d" * 64))
                execute(f"INSERT INTO public.deployments (status, id) VALUES ('RUNNING', '{RUNTIME}')")
                with self.assertRaisesRegex(collector.Refusal, "unapproved-running-workload"):
                    collector.database_counts(dict(local, retained_runtimes=[RUNTIME, DEPLOYMENT]))

@unittest.skipUnless(hasattr(os, "geteuid"), "POSIX filesystem semantics required")
class TransportTests(unittest.TestCase):
    """Approved SSH-tunnel backend transport schema and live verification."""

    def transport(self):
        return {"topology": "ssh-tunnel", "unit": "cloudpilot-execution-tunnel.service",
                "listen": "127.0.0.1", "local_port": 18094,
                "destination": "cloudpilot-tunnel@172.31.14.213",
                "remote_listen": "127.0.0.1", "remote_port": 18094,
                "identity_file": "/home/ubuntu/.ssh/cloudpilot-execution-tunnel",
                "known_hosts": "/home/ubuntu/.ssh/cloudpilot-execution-known-hosts",
                "host_key_sha256": "SHA256:" + "A" * 43, "upstream_port": 18090}

    def test_transport_schema_fail_closed(self):
        good = {"backend_transport": self.transport()}
        self.assertEqual(collector.approved_backend_transport(good)["topology"], "ssh-tunnel")
        self.assertIsNone(collector.approved_backend_transport({}))
        cases = [
            {"topology": "direct"}, {"listen": "0.0.0.0"}, {"listen": "172.31.14.213"},
            {"remote_listen": "0.0.0.0"}, {"local_port": 0}, {"local_port": "18094"},
            {"local_port": 65536}, {"destination": "cloudpilot-tunnel@localhost"},
            {"destination": "cloudpilot-tunnel@127.0.0.1:22"}, {"destination": "Bad User@172.31.14.213"},
            {"identity_file": "relative/path"}, {"identity_file": "/etc/../shadow"},
            {"known_hosts": "/home/ubuntu/.ssh/known_hosts\x00"},
            {"host_key_sha256": "SHA256:short"}, {"host_key_sha256": "MD5:" + "A" * 43},
            {"unit": "ssh.service"}, {"unit": "cloudpilot-x.service.extra"},
            {"upstream_port": True},
        ]
        for change in cases:
            with self.subTest(change=change), self.assertRaises(collector.Refusal):
                collector.approved_backend_transport({"backend_transport": {**self.transport(), **change}})
        for key in self.transport():
            broken = self.transport()
            del broken[key]
            with self.subTest(missing=key), self.assertRaises(collector.Refusal):
                collector.approved_backend_transport({"backend_transport": broken})
        with self.assertRaises(collector.Refusal):
            collector.approved_backend_transport({"backend_transport": {**self.transport(), "extra": 1}})
        with self.assertRaises(collector.Refusal):
            collector.approved_backend_transport({"backend_transport": "ssh-tunnel"})

    def ssh_argv(self, transport, overrides=()):
        argv = ["/usr/bin/ssh", "-NT", "-i", transport["identity_file"],
                "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
                "-o", "StrictHostKeyChecking=yes",
                "-o", f"UserKnownHostsFile={transport['known_hosts']}",
                "-o", "GlobalKnownHostsFile=/dev/null", "-o", "HostKeyAlgorithms=ssh-ed25519",
                "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "-L", f"{transport['listen']}:{transport['local_port']}:"
                      f"{transport['remote_listen']}:{transport['remote_port']}",
                transport["destination"]]
        for old, new in overrides:
            argv[argv.index(old)] = new
        return argv

    def fixture_files(self, directory, transport):
        identity = Path(directory) / "tunnel-key"
        identity.write_bytes(b"fixture-private-key")
        identity.chmod(0o600)
        transport["identity_file"] = str(identity)
        # Real ed25519 public key blob for a stable fingerprint.
        key_line = ("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMiLbtc9ElkM8Zh5Fh8KNwP3xXnh+i3QKQ12wsFcOJhC")
        hosts = Path(directory) / "known_hosts"
        hosts.write_text(f"{transport['destination'].partition('@')[2]} {key_line}\n")
        hosts.chmod(0o600)
        transport["known_hosts"] = str(hosts)
        transport["host_key_sha256"] = "SHA256:6YQxVmTAFl5FRHNVDMA/4m9eDHwPWTrLVHPyfP2FzZo"
        return transport

    def verify(self, transport, argv=None, ss=None, properties=None):
        properties = properties or {
            "LoadState": "loaded", "ActiveState": "active", "SubState": "running",
            "FragmentPath": f"/etc/systemd/system/{transport['unit']}", "User": "ubuntu",
            "MainPID": "574", "InvocationID": "a" * 32}
        argv = self.ssh_argv(transport) if argv is None else argv
        cmdline = b"\0".join(part.encode() for part in argv) + b"\0"
        ss = ss if ss is not None else (
            "LISTEN 0 128 127.0.0.1:18094 0.0.0.0:* users:((\"ssh\",pid=574,fd=4))\n")

        def fake_run(args, **_kwargs):
            if args[0] == "id":
                return "1000"
            if args[0] == "ss":
                return ss
            raise AssertionError(args)

        original = Path.read_bytes
        real_lstat, real_fstat = os.lstat, os.fstat

        def read_bytes(self):
            if str(self).startswith("/proc/") and str(self).endswith("/cmdline"):
                return cmdline
            return original(self)

        def owned(info):
            return os.stat_result((info.st_mode, info.st_ino, info.st_dev, info.st_nlink,
                                   1000, info.st_gid, info.st_size, info.st_atime,
                                   info.st_mtime, info.st_ctime))

        with (patch.object(collector, "unit_property", side_effect=lambda _u, k: properties[k]),
              patch.object(collector, "run", side_effect=fake_run),
              patch.object(Path, "read_bytes", read_bytes),
              patch.object(os, "lstat", side_effect=lambda p, *a, **k: owned(real_lstat(p, *a, **k))),
              patch.object(os, "fstat", side_effect=lambda fd, *a, **k: owned(real_fstat(fd, *a, **k)))):
            return collector.verify_backend_transport(transport)

    def test_verify_backend_transport_positive_and_negatives(self):
        with tempfile.TemporaryDirectory() as directory:
            transport = self.fixture_files(directory, self.transport())
            self.assertEqual(self.verify(transport), {"invocation": "a" * 32})
            argv = self.ssh_argv(transport)
            negatives = [
                argv[:-1] + ["cloudpilot-tunnel@10.0.0.9"],
                argv[:-1] + ["other-user@172.31.14.213"],
                [a if a != "-NT" else "-N" for a in argv],
                [a if a != "-NT" else "-T" for a in argv],
                argv + ["-R", "127.0.0.1:9999:127.0.0.1:9999"],
                argv + ["-D", "1080"],
                argv + ["-o", "StrictHostKeyChecking=no"],
                argv + ["-o", "UserKnownHostsFile=/dev/null"],
                [a if a != "-L" else "-R" for a in argv],
                argv[:argv.index("-i")] + ["-i", "/etc/passwd"] + argv[argv.index("-i") + 2:],
            ]
            for bad in negatives:
                with self.subTest(argv=bad[-3:]), self.assertRaises(collector.Refusal):
                    self.verify(transport, argv=bad)
            for ss in ("",
                       "LISTEN 0 128 0.0.0.0:18094 0.0.0.0:* users:((\"ssh\",pid=574,fd=4))\n",
                       "LISTEN 0 128 127.0.0.1:18094 0.0.0.0:* users:((\"nginx\",pid=574,fd=4))\n",
                       "LISTEN 0 128 127.0.0.1:18094 0.0.0.0:* users:((\"ssh\",pid=999,fd=4))\n",
                       "LISTEN 0 128 127.0.0.1:18094 0.0.0.0:* users:((\"ssh\",pid=574,fd=4))\n"
                       "LISTEN 0 128 127.0.0.1:18094 0.0.0.0:* users:((\"ssh\",pid=574,fd=5))\n"):
                with self.subTest(ss=ss), self.assertRaises(collector.Refusal):
                    self.verify(transport, ss=ss)
            for key, value in (("ActiveState", "inactive"), ("SubState", "dead"),
                               ("FragmentPath", "/tmp/elsewhere.service"), ("User", "")):
                with self.subTest(key=key), self.assertRaises(collector.Refusal):
                    self.verify(transport, properties={**{
                        "LoadState": "loaded", "ActiveState": "active", "SubState": "running",
                        "FragmentPath": f"/etc/systemd/system/{transport['unit']}", "User": "ubuntu",
                        "MainPID": "574", "InvocationID": "a" * 32}, key: value})
            # Wrong pinned host key and extra known_hosts entries fail closed.
            transport["host_key_sha256"] = "SHA256:" + "B" * 43
            with self.assertRaisesRegex(collector.Refusal, "host-key"):
                self.verify(transport)
            transport["host_key_sha256"] = "SHA256:6YQxVmTAFl5FRHNVDMA/4m9eDHwPWTrLVHPyfP2FzZo"
            Path(transport["known_hosts"]).write_text(
                Path(transport["known_hosts"]).read_text() + "10.0.0.1 ssh-ed25519 AAAA\n")
            with self.assertRaisesRegex(collector.Refusal, "known-hosts"):
                self.verify(transport)

    def test_evidence_binding_binds_live_tunnel_identity(self):
        scope = {"reference": "fixture", "backend_transport": self.transport()}
        with tempfile.TemporaryDirectory() as directory:
            scope["backend_transport"] = self.fixture_files(directory, self.transport())
            with patch.object(collector, "PHASE6", True), \
                    patch.object(collector, "verify_backend_transport",
                                 return_value={"invocation": "b" * 32}) as verify:
                first = collector.evidence_binding("preflight", scope)
                verify.assert_called_once()
                with patch.object(collector, "verify_backend_transport",
                                  return_value={"invocation": "c" * 32}):
                    self.assertNotEqual(collector.evidence_binding("preflight", scope), first)
                self.assertNotEqual(collector.evidence_binding("preflight", dict(
                    scope, backend_transport={**scope["backend_transport"], "local_port": 18095})), first)
            with patch.object(collector, "PHASE6", True), \
                    patch.object(collector, "verify_backend_transport",
                                 side_effect=collector.Refusal("backend-tunnel-inactive")):
                with self.assertRaisesRegex(collector.Refusal, "backend-tunnel-inactive"):
                    collector.evidence_binding("preflight", scope)


if __name__ == "__main__":
    unittest.main()
