"""Deployment regression tests. Run fixture tests as root on disposable Linux."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import time
import unittest

SCRIPT = Path(__file__).with_name("cloudpilot-release.sh").read_text()
ENTRY = 'case ${1:-} in'
LIBRARY, MAIN = SCRIPT.split(ENTRY, 1)
API, WEB, WORKER = ("cloudpilot-" + role + ".service" for role in ("api", "web", "worker"))

FIXTURE = r"""
ask() {
  if [[ $fault == candidate-after-authorization && $1 == HEALTH-*-VERIFIED ]]; then
    touch "$sandbox/candidate-approval"
  fi
  if [[ $fault == authorization-denied && ( $1 == RECOVER-MIGRATION-* || $1 == ROTATE-* ) ]]; then fail; fi
  if [[ $fault == release-authorization-denied && $1 == RELEASE-* ]]; then fail; fi
  if [[ $1 == RESUME-* && $fault == database-changed-after-authorization ]]; then
    touch "$sandbox/database-changed"
  fi
}
check_stage() {
  [[ $fault != stage-verification ]] || fail
  if [[ $fault == slow-signed-verification ]]; then
    command sleep 1.1
    printf 'signed verification\n' >>"$sandbox/artifact-checks"
  fi
}
refresh_cutover_drain() {
  step=evidence-refresh
  if [[ $fault == cutover-authorization-denied ]]; then fail; fi
  if [[ $fault == cutover-scope-drift ]]; then
    printf 'fixture-1 %064d\n' 2 >"$sandbox/approved-scope"
  fi
  python3 -I -c '
import json
from pathlib import Path
import sys
import time
root = Path(sys.argv[1])
for gate in ("submission-barrier", "queue-drain", "database-outbox-drain", "recovery-drain"):
    path = root / (gate + ".json")
    record = json.loads(path.read_bytes())
    if sys.argv[2] == "slow-signed-verification" and gate == "submission-barrier":
        assert time.time() - record["observed_at"] > 120
    record["observed_at"] = int(time.time()) - (219 if sys.argv[2] == "cutover-expired" else 0)
    path.write_text(json.dumps(record))
' "$sandbox/evidence" "$fault"
}
verify_artifacts() { [[ $fault != invalid-app-signature ]] || fail; }
verified_recovery_toolkit() {
  [[ $fault != invalid-toolkit-signature ]] || return 1
  printf '%064d\n' 1
}
verify_disabled_features() { :; }
verify_console_listener() { :; }
verify_hosting_edge() {
  step=workload-nginx-configuration
  [[ $fault != nginx ]] || fail
}
verify_hosting_gateway() {
  step=workload-gateway
  [[ $fault != gateway ]] || fail
}
input_fingerprints() { printf 'approved-inputs\n'; }
migration() {
  printf 'migration %s\n' "$1" >>"$sandbox/log"
  if [[ $1 == closed && -e $sandbox/database-changed ]]; then return 1; fi
  [[ $fault != "migration:$1" ]]
}
git_read() { printf '%s\n' "$old_sha"; }
no_jobs() {
  if [[ $fault == systemd-busy && ! -e $sandbox/observed-systemd-job ]]; then
    touch "$sandbox/observed-systemd-job"
    return 1
  fi
  [[ $fault != systemd-never-idle ]]
}
live_unit() {
  [[ $(property "$1" ActiveState) == active && $(property "$1" WorkingDirectory) == "$2" ]]
}
property() {
  case $2 in
    InvocationID) printf '%032d\n' 1 ;;
    ActiveState)
      if [[ $1 == cloudpilot-alerts.service ]]; then
        case "$fault" in
          alerts-active) printf 'active\n' ;;
          alerts-activating) printf 'activating\n' ;;
          alerts-deactivating) printf 'deactivating\n' ;;
          alerts-unknown) printf 'unknown\n' ;;
          alerts-query-failed) return 1 ;;
          *) printf 'inactive\n' ;;
        esac
      elif [[ -e "$sandbox/$1.stopped" ]]; then
        printf 'inactive\n'
      else
        printf 'active\n'
      fi ;;
    MainPID) printf '0\n' ;;
    LoadState) printf 'loaded\n' ;;
    NeedDaemonReload) printf 'no\n' ;;
    WorkingDirectory)
      if [[ -e "$sandbox/$1.loaded" ]]; then printf '%s\n' "$new"; else printf '%s\n' "$old"; fi ;;
    ControlGroup) : ;;
    Result) printf 'success\n' ;;
    *) return 1 ;;
  esac
}
ctl() {
  [[ $1 == daemon-reload ]] || return 1
  printf 'reload\n' >>"$sandbox/log"
  [[ $fault != reload ]] || return 1
  if [[ $fault == database-changed-after-overrides ]]; then touch "$sandbox/database-changed"; fi
  if [[ $fault == environment-changed && ! -e $sandbox/environment-changed ]]; then
    touch "$sandbox/environment-changed"
    printf 'INTRUDER=1\n' >>"$sandbox/environment"
  fi
  if [[ $fault == ops-changed && ! -e $sandbox/ops-changed ]]; then
    touch "$sandbox/ops-changed"
    printf 'WORKLOAD_AUTO_PUBLISH_SINCE=2020-01-01T00:00:00Z\n' \
      >>"$sandbox/cloudpilot-config/multitenant-hosting.env"
  fi
  if [[ $fault == extra-dropin && ! -e $sandbox/extra-dropin ]]; then
    touch "$sandbox/extra-dropin"
    local intruder_unit
    for intruder_unit in "${units[@]}"; do
      printf '[Service]\nEnvironmentFile=%s\n' "$sandbox/environment" \
        >"$sandbox/$intruder_unit/extra.conf"
    done
  fi
  local unit dropin conf
  for unit in "${units[@]}"; do
    dropin=$(override "$unit")
    if [[ -f $dropin && ! -L $dropin ]]; then
      cat -- "$dropin" >"$sandbox/$unit.loaded-conf"
    else
      rm -f "$sandbox/$unit.loaded-conf"
    fi
    if [[ -f $sandbox/$unit.loaded-conf ]] &&
       grep -qF "WorkingDirectory=$new" "$sandbox/$unit.loaded-conf"; then
      touch "$sandbox/$unit.loaded"
    else
      rm -f "$sandbox/$unit.loaded"
    fi
    # systemd only reparses drop-ins at daemon-reload: record which *.conf
    # files were loaded so later additions stay invisible until the next
    # reload, while contents are still read live like the real unit files.
    : >"$sandbox/$unit.dropins"
    for conf in "$sandbox/$unit"/*.conf; do
      [[ -e $conf ]] || continue
      basename -- "$conf" >>"$sandbox/$unit.dropins"
    done
  done
}
bounded() {
  shift
  case $1 in
    python3)
      case $4 in
        rotation-current)
          [[ $fault != invalid-active-rotation ]] || return 1
          if [[ -e $state/trust-rotation ]]; then cat "$state/trust-rotation"; else printf 'legacy\n'; fi ;;
        rotation-check)
          [[ ! -e $state/trust-rotation && $fault != invalid-rotation-package ]] || return 1
          printf '%s %064d\n' "${10}" 1 ;;
        rotation-activate)
          [[ ! -e $state/trust-rotation ]] || return 1
          printf '%s %064d\n' "${10}" 1 >"$state/trust-rotation"
          cat "$state/trust-rotation" ;;
        *)
          if [[ ${!#} == check-submission-barrier ]]; then
            [[ $fault != live-submission-barrier ]]
            return
          fi
          if [[ ${!#} == check-stopped-previous-worker ]]; then
            [[ $fault != stopped-worker-unapproved && $fault != live-submission-barrier &&
               $(property cloudpilot-worker.service ActiveState) == inactive &&
               $(property cloudpilot-worker.service WorkingDirectory) == "$old" ]]
            return
          fi
          if [[ ${!#} == check-candidate-worker-maintenance ]]; then
            [[ $fault != candidate-worker-unsafe && ! -f $sandbox/candidate-approval ]]
            return
          fi
          [[ ${!#} == recovery-scope ]] || return 1
          cat "$sandbox/approved-scope" ;;
      esac ;;
    busctl)
      python3 -I "$sandbox/bus.py" "$2" "${@:3}" ;;
    systemctl)
      printf '%s %s\n' "$3" "$4" >>"$sandbox/log"
      [[ $fault != "$3:$4" ]] || return 1
      if [[ $3 == stop ]]; then touch "$sandbox/$4.stopped"; else rm -f "$sandbox/$4.stopped"; fi ;;
    *) return 1 ;;
  esac
}
health() {
  printf '%s\n' "$1" >>"$sandbox/probes"
  [[ $fault != health ]] && [[ $(wc -l <"$sandbox/probes") -ge 3 ]]
}
sleep() { :; }
touch() {
  [[ $fault != before-stop || $* != *interruption-started ]] || return 1
  command touch "$@"
}
ln() {
  if [[ $fault == interrupt && $4 == *"$unit_to_fail"* ]]; then kill -TERM "$$"; fi
  [[ $fault != link || $4 != *"$unit_to_fail"* ]] || return 1
  command ln "$@"
}
rm() {
  if [[ $fault == rollback-interrupt && $* == *"$unit_to_fail"*99-cloudpilot-release.conf* ]]; then
    kill -TERM "$$"
  fi
  command rm "$@"
}
"""

BUS = """
import json
import os
from pathlib import Path
import sys

root = Path(os.environ["sandbox"])
interface = sys.argv[-1].rsplit(".", 1)[-1]
unit = sys.argv[5].rsplit("/", 1)[-1].replace("_2d", "-").replace("_2e", ".")
loaded_conf = root / f"{unit}.loaded-conf"
loaded = loaded_conf.is_file()
# Drop-ins present before the first observation model the already-loaded
# boot state; ctl daemon-reload refreshes the name list for later changes.
dropins_file = root / f"{unit}.dropins"
if not dropins_file.exists():
    with dropins_file.open("w") as out:
        for conf in sorted((root / unit).glob("*.conf")):
            print(conf.name, file=out)
loaded_dropins = dropins_file.read_text().splitlines()
stopped = (root / f"{unit}.stopped").exists()
phase6 = os.getenv("phase6_fixture") == "yes"
names = json.loads((root / "properties").read_text())
props = {name: {"type": "s", "data": ""} for name in names}
override = root / unit / ("zz-cloudpilot-phase6.conf" if phase6 else "99-cloudpilot-release.conf")
working_directory = str(root / "old")
if loaded:
    for line in loaded_conf.read_text().splitlines():
        if line.startswith("WorkingDirectory="):
            working_directory = line.split("=", 1)[1]
for name in os.environ["dependency_names"].split():
    values = ["a.service", "b.service"]
    if name == "RequiresMountsFor":
        values.append(working_directory)
    props[name] = {"type": "as", "data": values[::-1] if stopped else values}
props["FragmentPath"]["data"] = str(root / "unit")
props["DropInPaths"] = {"type": "as", "data": [str(root / "unrelated.conf")]}
props["EnvironmentFiles"] = {"type": "a(sb)", "data": [[str(root / "environment"), False]]}
if loaded:
    candidate = working_directory == str(root / "new")
# systemd merges drop-ins in lexical order at daemon-reload time, so every
# loaded *.conf contributes its EnvironmentFile lines at its sorted position.
for name in loaded_dropins:
    dropin = root / unit / name
    props["DropInPaths"]["data"].append(str(dropin))
    for line in dropin.read_text().splitlines():
        if line.startswith("EnvironmentFile="):
            props["EnvironmentFiles"]["data"].append([line.split("=", 1)[1], False])
if loaded and candidate and os.environ["fault"] == "overlay-duplicate":
    props["EnvironmentFiles"]["data"].append(list(props["EnvironmentFiles"]["data"][-1]))
if loaded and candidate and os.environ["fault"] == "overlay-order" and len(props["EnvironmentFiles"]["data"]) > 1:
    props["EnvironmentFiles"]["data"][-2], props["EnvironmentFiles"]["data"][-1] = \
        props["EnvironmentFiles"]["data"][-1], props["EnvironmentFiles"]["data"][-2]
props["Environment"] = {"type": "as", "data": [f"{key}=false" for key in (
    "AWS_INVENTORY_ENABLED", "AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED",
    "HEALTH_MONITORING_ENABLED", "PERSONA_ASSISTANT_READ_ONLY"
)]}
props["UnsetEnvironment"] = {"type": "as", "data": []}
if os.environ["fault"] == "unsafe-flags":
    props["Environment"]["data"].append("AUTO_RECOVERY_ENABLED=true")
props["ActiveState"] = {"type": "s", "data": "inactive" if stopped else "active"}
for name in [name for name in names if name.endswith("Ex")]:
    props[name] = {"type": "a(sasasttttuii)", "data": []}
argv = ["/bin/sleep", "secret; pid=argument", "second argument"]
if phase6 and loaded and unit == "cloudpilot-web.service":
    argv = ["/usr/bin/node", "node_modules/next/dist/bin/next", "start", "apps/web", "--hostname", "127.0.0.1", "--port", "3101"]
if loaded and os.environ["fault"] == "config":
    argv[1:] = reversed(argv[1:])
if loaded and os.environ["fault"] == "flags":
    flags = ["ignore-failure"]
else:
    flags = []
props["ExecStartEx"]["data"] = [[argv[0], argv, flags, *([0] * 7 if stopped else [1, 2, 3, 4, 5, 6, 7])]]
if interface == "Unit":
    print(json.dumps({"type": "a{sv}", "data": [props]}))
else:
    print(json.dumps({"type": "a{sv}", "data": [{}]}))
"""

PROPERTY_NAMES = re.search(r"local -a properties=\((.*?)\)", LIBRARY, re.S)[1].split()
PROPERTY_NAMES += re.search(r"local -a commands=\((.*?)\)", LIBRARY, re.S)[1].split()
DEPENDENCIES = re.search(r'dependencies = set\("(.*?)"', LIBRARY)[1]
PHASE6_PROFILE = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-phase6.py")))["phase6_profile"]


class Phase6ProfileTests(unittest.TestCase):
    def test_materialized_git_index_is_readable_and_immutable_to_an_unprivileged_runner(self):
        freeze_index = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-console-bundle.py")))["freeze_git_index"]
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            app.chmod(0o755)
            subprocess.run(["git", "init", "-q", str(app)], check=True)
            (app / "tracked").write_text("fixture\n")
            subprocess.run(["git", "-C", str(app), "add", "tracked"], check=True)
            subprocess.run(["git", "-C", str(app), "-c", "user.name=Fixture",
                            "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"], check=True)
            index = app / ".git/index"
            index.chmod(0o600)
            original = index.read_bytes()
            unprivileged = {"user": "nobody", "group": 65534, "extra_groups": [],
                            "env": dict(os.environ, XDG_CONFIG_HOME=directory, GIT_CONFIG_GLOBAL="/dev/null")}
            git = ["git", "--no-optional-locks", "-c", f"safe.directory={app}", "-C", str(app)]
            self.assertNotEqual(subprocess.run([*git, "status", "--porcelain"], capture_output=True,
                                               **unprivileged).returncode, 0)
            freeze_index(app)
            self.assertEqual(subprocess.check_output([*git, "status", "--porcelain"], **unprivileged), b"")
            self.assertEqual(subprocess.check_output([*git, "ls-files", "-v"], **unprivileged), b"H tracked\n")
            self.assertEqual(index.stat().st_mode & 0o777, 0o444)
            self.assertEqual(index.stat().st_uid, 0)
            for path in (index, index.parent, app):
                self.assertEqual(subprocess.run(["test", "-w", str(path)], **unprivileged).returncode, 1)
            self.assertEqual(index.read_bytes(), original)
            os.link(index, index.with_name("extra-index"))
            with self.assertRaisesRegex(ValueError, "unsafe staged Git index"):
                freeze_index(app)

    def test_requires_root_owned_inputs_and_pins_the_actual_previous_and_reviewed_commits(self):
        candidate = "a" * 40
        previous = "b" * 40
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inputs = root / f"release-phase6-{candidate}"
            inputs.mkdir(mode=0o700)
            baseline = inputs / "baseline.json"
            prior_root = f"/home/ubuntu/cloudpilot-releases/{previous[:7]}"
            values = {"previous_commit": previous, "previous_root": prior_root, "api_port": 8101, "web_port": 3101}
            baseline.write_text(json.dumps(values))
            baseline.chmod(0o600)
            self.assertEqual(PHASE6_PROFILE(candidate, root), (f"phase6-{candidate}", inputs,
                             f"/home/ubuntu/cloudpilot-releases/{candidate}", previous, prior_root, 8101, 3101))
            for replacement in ({"previous_root": "/var/tmp/unknown"}, {"previous_commit": candidate}, {"api_port": 80}):
                with self.subTest(replacement=replacement), self.assertRaises(ValueError):
                    baseline.write_text(json.dumps(values | replacement))
                    PHASE6_PROFILE(candidate, root)
            baseline.write_text(json.dumps(values))
            baseline.chmod(0o644)
            with self.assertRaises(ValueError):
                PHASE6_PROFILE(candidate, root)
            with self.assertRaises(ValueError):
                PHASE6_PROFILE(candidate[:7], root)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.state = self.root / "transaction"
        self.evidence = self.root / "evidence"
        self.evidence.mkdir(mode=0o700)
        self.script = self.root / "release.sh"
        self.phase6 = False
        for unit in (API, WEB, WORKER):
            (self.root / unit).mkdir(mode=0o700)
        for name in ("unit", "unrelated.conf", "environment"):
            (self.root / name).write_text("# fixture\n")
        (self.root / "bus.py").write_text(BUS)
        (self.root / "properties").write_text(json.dumps(PROPERTY_NAMES))
        (self.root / "cloudpilot-release-console-config.py").write_text(
            Path(__file__).with_name("cloudpilot-release-console-config.py").read_text())
        (self.root / "cloudpilot-release-features.py").write_text(
            Path(__file__).with_name("cloudpilot-release-features.py").read_text())
        script = LIBRARY + FIXTURE + ENTRY + MAIN
        replacements = {
            "/var/lib/cloudpilot-release-0a4afa1": str(self.state),
            "/var/lib/cloudpilot-release-evidence-0a4afa1": str(self.evidence),
            "/var/lib": str(self.root),
            "/home/ubuntu/cloudpilot-releases/0a4afa1": str(self.root / "new"),
            "/home/ubuntu/CloudPilot": str(self.root / "old"),
            "/etc/systemd/system/%s.d": str(self.root / "%s"),
            "/etc/cloudpilot": str(self.root / "cloudpilot-config"),
        }
        for before, after in replacements.items():
            script = script.replace(before, after)
        self.script.write_text(script)

    def test_dedicated_alerts_interlock_blocks_unsafe_states(self):
        for fault in (
            "alerts-active",
            "alerts-activating",
            "alerts-deactivating",
            "alerts-unknown",
            "alerts-query-failed",
        ):
            with self.subTest(fault=fault):
                self.release(
                    "deploy",
                    fault,
                    "dedicated-alerts-interlock",
                )
                self.assertFalse(self.state.exists())
                self.assertFalse((self.root / "log").exists())

    def test_dedicated_alerts_interlock_blocks_activation_record(self):
        activation = self.root / "cloudpilot-alerts-activation"
        activation.mkdir(mode=0o700)

        self.release(
            "deploy",
            failure="dedicated-alerts-interlock",
        )

        self.assertTrue(activation.is_dir())
        self.assertFalse(self.state.exists())
        self.assertFalse((self.root / "log").exists())

    def override(self, unit):
        return self.root / unit / ("zz-cloudpilot-phase6.conf" if self.phase6 else "99-cloudpilot-release.conf")

    def enable_phase6(self):
        self.phase6 = True
        (self.root / "approved-scope").write_text(f"fixture-1 {'a' * 64}\n")
        for role in ("api", "web", "worker"):
            (self.root / f"{role}.env").write_text("# fixture overlay\n")
        script = self.script.read_text()
        launch = 'phase6=yes\nconsole=yes\ninputs="$sandbox"\nevidence_directory() { printf "%s/evidence" "$sandbox"; }\n'
        self.script.write_text(script.replace(ENTRY, launch + ENTRY, 1))

    def enable_phase6_upgrade(self):
        """Simulate a Phase 6 -> Phase 6 release with an approved previous override."""
        self.enable_phase6()
        old_sha = re.search(r"old_sha=(\w+)", SCRIPT)[1]
        previous_root = f"/home/ubuntu/cloudpilot-releases/{old_sha}"
        previous_state = self.root / f"cloudpilot-release-phase6-{old_sha}"
        previous_inputs = self.root / "cloudpilot-config" / f"release-phase6-{old_sha}"
        previous_state.mkdir(mode=0o700)
        previous_inputs.mkdir(parents=True, mode=0o700)
        manifest = []
        for unit, role in ((API, "api"), (WEB, "web"), (WORKER, "worker")):
            env = previous_inputs / f"{role}.env"
            env.write_text(f"PREVIOUS_{role.upper()}=1\n")
            env.chmod(0o600)
            manifest.append(f"{hashlib.sha256(env.read_bytes()).hexdigest()}  {env}\n")
            dropin = ["[Service]", f"WorkingDirectory={previous_root}",
                      f"EnvironmentFile={env}"]
            if unit == WEB:
                dropin += ["ExecStart=", "ExecStart=/usr/bin/node node_modules/next/dist/bin/next "
                           "start apps/web --hostname 127.0.0.1 --port 3101"]
            record = previous_state / f"{unit}.conf"
            record.write_text("\n".join(dropin) + "\n")
            record.chmod(0o600)
            os.link(record, self.override(unit))
        (previous_state / "inputs.sha256").write_text("".join(manifest))
        (previous_state / "inputs.sha256").chmod(0o600)
        for unit in (API, WEB, WORKER):
            (self.root / f"{unit}.loaded-conf").write_text(self.override(unit).read_text())
        script = self.script.read_text()
        launch = f"old={previous_root}\n"
        self.script.write_text(script.replace(ENTRY, launch + ENTRY, 1))
        self.previous_state = previous_state
        self.previous_inputs = previous_inputs

    def enable_operational_overlay(self, units=(API, WORKER), env_text=None, manifest=True):
        """Install an approved persistent operational overlay like production's
        zzzzz-cloudpilot-multitenant.conf drop-ins."""
        config_dir = self.root / "cloudpilot-config"
        config_dir.mkdir(exist_ok=True)
        env = config_dir / "multitenant-hosting.env"
        env.write_text(env_text if env_text is not None else
                       "WORKLOAD_HOSTING_ENABLED=true\n"
                       "WORKLOAD_MULTI_TENANT_ENABLED=true\n"
                       "WORKLOAD_AUTO_PUBLISH_SINCE=2026-12-09T18:26:07Z\n")
        env.chmod(0o600)
        if manifest:
            manifest_path = config_dir / "operational-overlays"
            manifest_path.write_text(f"{env}\n")
            manifest_path.chmod(0o600)
        for unit in units:
            (self.root / unit / "zzzzz-cloudpilot-ops.conf").write_text(
                f"[Service]\nEnvironmentFile={env}\n")
        self.ops_env = env
        self.ops_manifest = config_dir / "operational-overlays"

    def evidence_for(self, mode, stale_gate=None, attestation_gate=None, age=1000):
        for gate in ("release-provenance", "effective-flags", "identity-permissions", "dependency-health",
                     "metadata-firewall", "submission-barrier", "queue-drain", "database-outbox-drain",
                     "recovery-drain"):
            record = self.evidence / f"{gate}.json"
            binding = {"dependency_binding": "a" * 64} if self.phase6 else {}
            record.write_text(json.dumps(dict(
                gate=gate, mode=mode, verdict="pass", reference="fixture-1",
                source="operator-attestation" if gate == attestation_gate else "observer",
                observed_at=int(time.time()) - (age if gate == stale_gate else 0),
                old_sha=re.search(r"old_sha=(\w+)", SCRIPT)[1],
                new_sha=re.search(r"new_sha=(\w+)", SCRIPT)[1],
                boot_id=Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                docker_invocation=f"{1:032}", firewall_invocation=f"{1:032}",
                **binding,
            )))
            record.chmod(0o600)

    def release(self, mode, fault="", failure=None, prepare_evidence=True, arguments=()):
        if prepare_evidence:
            self.evidence_for(mode)
        result = subprocess.run(
            ["bash", self.script, mode, *arguments], capture_output=True, text=True, timeout=45,
            env=dict(os.environ, sandbox=str(self.root), fault=fault, unit_to_fail=WEB,
                     dependency_names=DEPENDENCIES, phase6_fixture="yes" if self.phase6 else "no"),
        )
        self.assertEqual(result.returncode, int(failure is not None), result.stdout + result.stderr)
        if failure:
            self.assertIn(failure, result.stderr)
        self.assertNotIn("secret", result.stdout + result.stderr)
        return result

    def test_phase6_cutover_and_rollback_restore_prior_unit_configuration(self):
        self.enable_phase6()
        self.release("deploy")
        self.assertTrue((self.state / "migration-verified").is_file())
        self.release("rollback")
        self.assert_restored()

    def test_phase6_requires_the_live_barrier_in_addition_to_attestation(self):
        self.enable_phase6()
        self.release("deploy", "live-submission-barrier", "live-submission-barrier")
        self.assertFalse((self.state / "interruption-started").exists())

    def test_phase6_preserves_a_verified_stopped_previous_worker_through_cutover_and_rollback(self):
        self.enable_phase6()
        (self.root / f"{WORKER}.stopped").touch()
        self.release("preflight", "stopped-worker-unapproved", "stopped-previous-worker")
        self.release("preflight", "live-submission-barrier", "stopped-previous-worker")
        self.release("preflight")
        self.release("deploy")
        log = self.root / "log"
        self.assertNotIn(f"stop {WORKER}", log.read_text())
        self.assertIn(f"start {WORKER}", log.read_text())
        self.assertTrue((self.state / "previous-worker-stopped").is_file())
        log.write_text("")
        self.release("rollback")
        self.assertIn(f"stop {WORKER}", log.read_text())
        self.assertNotIn(f"start {WORKER}", log.read_text())
        self.assert_restored()

    def test_phase6_rejects_an_inactive_api_or_web_even_with_stopped_worker(self):
        self.enable_phase6()
        (self.root / f"{WORKER}.stopped").touch()
        for unit in (API, WEB):
            with self.subTest(unit=unit):
                stopped = self.root / f"{unit}.stopped"
                stopped.touch()
                self.release("deploy", failure="previous-override-verification")
                self.assertFalse((self.state / "interruption-started").exists())
                stopped.unlink()

    def test_phase6_resume_requires_the_recorded_stopped_worker_identity(self):
        self.enable_phase6()
        (self.root / f"{WORKER}.stopped").touch()
        self.release("deploy", "candidate-after-authorization", "candidate-worker-maintenance")
        (self.root / "candidate-approval").unlink()
        marker = self.state / "previous-worker-stopped"
        contents = marker.read_bytes()
        marker.unlink()
        self.release("resume", failure="verify-transaction")
        marker.write_bytes(contents)
        marker.chmod(0o600)
        self.release("resume", "candidate-worker-unsafe", "candidate-worker-maintenance")

    def test_phase6_checks_nginx_before_interrupting_services(self):
        self.enable_phase6()
        self.release("deploy", "nginx", "workload-nginx-configuration")
        self.assertFalse(self.state.exists())

    def test_post_evidence_failures_report_the_actual_stage(self):
        # Regression: the last evidence gate used to leave a stale step label,
        # so approval and stage failures were misreported as
        # evidence-metadata-firewall.
        self.enable_phase6()
        denied = self.release("preflight", "release-authorization-denied", "release-authorization")
        self.assertNotIn("evidence-metadata-firewall", denied.stderr)
        staged = self.release("preflight", "stage-verification", "release-stage-verification")
        self.assertNotIn("evidence-metadata-firewall", staged.stderr)

    def test_check_stage_assigns_a_stage_for_every_check_group(self):
        body = SCRIPT.split("check_stage() {", 1)[1].split("\n}\n", 1)[0]
        for label in ("release-git-state", "release-build-artifacts",
                      "release-readiness-runtime", "release-artifact-verification"):
            self.assertIn(f"step='{label}'", body)

    def test_systemd_gate_waits_for_transient_jobs_and_refuses_a_busy_host(self):
        self.enable_phase6()
        self.release("preflight", "systemd-busy")
        self.assertTrue((self.root / "observed-systemd-job").is_file())
        self.release("preflight", "systemd-never-idle", "preflight/systemd-job-baseline")
        self.assertFalse(self.state.exists())

    def test_phase6_upgrade_replaces_the_previous_release_overlay(self):
        self.enable_phase6_upgrade()
        self.release("deploy")
        self.assertTrue((self.state / "migration-verified").is_file())
        for unit, role in ((API, "api"), (WEB, "web"), (WORKER, "worker")):
            dropin = self.override(unit).read_text()
            self.assertIn(f"EnvironmentFile={self.root}/{role}.env", dropin)
            self.assertNotIn(str(self.previous_inputs), dropin)
        self.release("rollback")
        self.assertTrue((self.state / "rollback-verified").is_file())
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).is_file())
            self.assertTrue(self.override(unit).samefile(self.previous_state / f"{unit}.conf"))
            self.assertEqual((self.root / f"{unit}.stopped").exists(), unit == WORKER)

    def test_phase6_upgrade_interrupted_deploy_resumes_and_rolls_back(self):
        self.enable_phase6_upgrade()
        self.release("deploy", f"start:{WEB}", f"start {WEB}")
        self.release("resume")
        for unit, role in ((API, "api"), (WEB, "web"), (WORKER, "worker")):
            self.assertIn(f"EnvironmentFile={self.root}/{role}.env", self.override(unit).read_text())
        self.release("rollback")
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).samefile(self.previous_state / f"{unit}.conf"))

    def test_phase6_upgrade_rejects_tampered_previous_overlay(self):
        self.enable_phase6_upgrade()
        (self.previous_inputs / "api.env").write_text("TAMPERED=1\n")
        self.release("deploy", failure="record-settings")
        self.assertFalse((self.state / "interruption-started").exists())

    def test_phase6_upgrade_rejects_modified_base_environment(self):
        self.enable_phase6_upgrade()
        self.release("deploy", "environment-changed", "verify-settings")
        (self.root / "environment").write_text("# fixture\n")
        self.release("rollback")
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).samefile(self.previous_state / f"{unit}.conf"))

    def test_phase6_upgrade_rejects_unauthorized_dropin_and_overlay_faults(self):
        for fault, stage in (("extra-dropin", "verify-settings"),
                             ("overlay-duplicate", "verify-settings"),
                             ("overlay-order", "verify-settings")):
            with self.subTest(fault=fault):
                self.setUp()
                self.enable_phase6_upgrade()
                self.release("deploy", fault, stage)
                if fault == "extra-dropin":
                    # The unauthorized drop-in persists on disk like a real
                    # intruder file; rollback stays fail-closed until an
                    # operator removes it and reloads systemd.
                    for unit in (API, WEB, WORKER):
                        intruder = self.root / unit / "extra.conf"
                        if intruder.exists():
                            intruder.unlink()
                        dropins = self.root / f"{unit}.dropins"
                        if dropins.exists():
                            dropins.write_text("".join(
                                line for line in dropins.read_text().splitlines(keepends=True)
                                if line.strip() != "extra.conf"))
                self.release("rollback")

    def test_phase6_upgrade_with_operational_overlay_records_and_restores(self):
        # Production shape: previous release overlay, then the approved
        # persistent operational overlay as the final EnvironmentFile.
        self.enable_phase6_upgrade()
        self.enable_operational_overlay()
        self.release("deploy")
        self.assertTrue((self.state / "migration-verified").is_file())
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).is_file())
        self.release("rollback")
        self.assertTrue((self.state / "rollback-verified").is_file())
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).samefile(self.previous_state / f"{unit}.conf"))
            self.assertEqual((self.root / f"{unit}.stopped").exists(), unit == WORKER)
        # The operational overlay is operator-owned and survives rollback.
        self.assertTrue(self.ops_env.is_file())
        self.assertIn("WORKLOAD_MULTI_TENANT_ENABLED=true", self.ops_env.read_text())

    def test_operational_overlay_first_deploy_and_repeat_upgrade(self):
        self.enable_phase6()
        self.enable_operational_overlay()
        self.release("deploy")
        self.release("rollback")
        self.assert_restored()
        # A repeated upgrade against the same approved previous overlay passes.
        shutil.rmtree(self.state)
        self.release("deploy")
        self.assertTrue((self.state / "migration-verified").is_file())

    def test_operational_overlay_drift_between_preparation_and_activation(self):
        self.enable_phase6_upgrade()
        self.enable_operational_overlay()
        self.release("deploy", "ops-changed", "verify-settings")
        self.enable_operational_overlay()
        self.release("rollback")
        self.assertTrue((self.state / "rollback-verified").is_file())
        for unit in (API, WEB, WORKER):
            self.assertTrue(self.override(unit).samefile(self.previous_state / f"{unit}.conf"))

    def test_operational_overlay_rejects_unauthorized_and_unsafe_entries(self):
        scenarios = []
        # Unapproved trailing environment file after the operational overlay.
        scenarios.append(("extra-env", lambda: (
            (self.root / "cloudpilot-config" / "intruder.env").write_text("WORKLOAD_X=1\n"),
            (self.root / API / "zzzzzz-intruder.conf").write_text(
                f"[Service]\nEnvironmentFile={self.root / 'cloudpilot-config' / 'intruder.env'}\n"))))
        # Operational overlay before the release overlay changes precedence.
        scenarios.append(("early-ops", lambda: (
            (self.root / API / "aa-ops.conf").write_text(
                f"[Service]\nEnvironmentFile={self.ops_env}\n"),
            (self.root / API / "zzzzz-cloudpilot-ops.conf").unlink())))
        # Operational overlay content outside the WORKLOAD_* policy.
        scenarios.append(("foreign-key", lambda: self.enable_operational_overlay(
            env_text="DATABASE_URL=postgresql://evil\n")))
        # Unsafe overlay file permissions.
        scenarios.append(("unsafe-mode", lambda: self.ops_env.chmod(0o666)))
        # Symlink substitution.
        scenarios.append(("symlink", lambda: (
            self.ops_env.rename(self.root / "cloudpilot-config" / "real.env"),
            self.ops_env.symlink_to(self.root / "cloudpilot-config" / "real.env"))))
        # Manifest entry for a missing file.
        scenarios.append(("missing-file", lambda: (
            self.ops_manifest.write_text(f"{self.root / 'cloudpilot-config' / 'gone.env'}\n"))))
        # Duplicate manifest entries.
        scenarios.append(("duplicate-entry", lambda: (
            self.ops_manifest.write_text(f"{self.ops_env}\n{self.ops_env}\n"))))
        # Manifest listing a path outside the approved root.
        scenarios.append(("outside-root", lambda: (
            self.ops_manifest.write_text("/etc/passwd.env\n"))))
        for fault, apply in scenarios:
            with self.subTest(fault=fault):
                self.setUp()
                self.enable_phase6_upgrade()
                self.enable_operational_overlay()
                apply()
                self.release("deploy", failure="record-settings")
                self.assertFalse((self.state / "interruption-started").exists())

    def test_operational_overlay_requires_manifest_approval(self):
        self.enable_phase6_upgrade()
        self.enable_operational_overlay(manifest=False)
        self.release("deploy", failure="record-settings")
        self.assertFalse((self.state / "interruption-started").exists())

    def test_operational_overlay_rejects_tampered_previous_fingerprint(self):
        self.enable_phase6_upgrade()
        self.enable_operational_overlay()
        self.release("deploy")
        (self.previous_inputs / "api.env").write_text("TAMPERED=1\n")
        self.release("rollback", failure="verify-settings")

    def test_phase6_gateway_failure_blocks_cutover_and_allows_verified_resume(self):
        self.enable_phase6()
        self.release("deploy", "gateway", "workload-gateway")
        self.assertTrue((self.state / "migration-verified").is_file())
        self.release("resume", "gateway", "workload-gateway")
        self.release("resume")
        self.release("rollback")
        self.assert_restored()

    def test_phase6_startup_failure_resumes_from_signed_migrated_candidate(self):
        self.enable_phase6()
        self.release("deploy", f"start:{WEB}", f"start {WEB}")
        self.release("resume")
        self.release("rollback")
        self.assert_restored()

    def test_phase6_interrupted_override_installation_requires_rollback(self):
        self.enable_phase6()
        self.release("deploy", "interrupt", f"install-override {WEB}")
        self.release("resume", failure="resume-override-integrity")
        self.release("rollback")
        self.assert_restored()

    def test_phase6_uncertain_migration_blocks_activation_and_in_place_rollback(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        self.release("resume", failure="resume-migration-markers")
        self.release("rollback", failure="rollback-migration-state")

    def test_phase6_records_recovery_only_then_separate_resume_installs_overrides(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        self.release("recover-migration")
        receipt = self.state / "migration-verified"
        self.assertRegex(receipt.read_text(), r"^phase6-reconciled-v1 [a-f0-9]{40} [a-f0-9]{64}\n$")
        for unit in (API, WEB, WORKER):
            self.assertFalse(self.override(unit).exists())
            self.assertTrue((self.root / f"{unit}.stopped").is_file())
        self.release("recover-migration", failure="verify-migration-recovery-state")
        self.release("resume", "interrupt", "resume-recovered-overrides")
        self.assertTrue(self.override(API).is_file())
        self.assertFalse(self.override(WEB).exists())
        self.release("resume")
        self.release("rollback")
        self.assert_restored()

    def test_phase6_rotation_requires_approval_and_binds_receipt_to_activated_trust(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        original = {path: path.read_bytes() for path in self.state.iterdir()}
        approval = "e" * 64
        arguments = (str(self.root / "rotation-package"), approval)
        rotate = "authorize-trust-rotation"
        for fault, stage in (("invalid-rotation-package", "verify-rotation-package"),
                             ("authorization-denied", "authorize-trust-rotation"),
                             ("invalid-app-signature", "verify-rotation-application"),
                             ("migration:closed", "verify-rotation-application")):
            with self.subTest(fault=fault):
                self.release(rotate, fault, stage, prepare_evidence=False, arguments=arguments)
                self.assertFalse((self.state / "trust-rotation").exists())
        self.release(rotate, prepare_evidence=False, arguments=arguments)
        self.assertEqual({path: path.read_bytes() for path in original}, original)
        self.assertFalse((self.state / "migration-verified").exists())
        self.assertFalse(any(self.override(unit).exists() for unit in (API, WEB, WORKER)))
        self.release(rotate, failure="verify-rotation-package", prepare_evidence=False, arguments=arguments)
        self.release("recover-migration", "invalid-active-rotation", "verify-release-trust")
        self.release("recover-migration")
        receipt = self.state / "migration-verified"
        expected = receipt.read_text()
        self.assertRegex(expected, rf"^phase6-rotated-v1 [a-f0-9]{{40}} [a-f0-9]{{64}} {approval}\n$")
        for mode in ("resume", "rollback"):
            self.release(mode, "invalid-active-rotation", "verify-release-trust")
        receipt.write_text(expected.replace(approval, "f" * 64))
        self.release("resume", failure="verify-migration-receipt")
        self.release("rollback", failure="verify-migration-receipt")
        receipt.write_text(expected)
        self.release("resume")
        self.release("rollback")
        self.assert_restored()
        self.assertTrue((self.state / "trust-rotation").exists())

    def test_phase6_recovery_refuses_incomplete_or_unapproved_reconciliation(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        for fault, reason in (
            ("invalid-toolkit-signature", "verify-recovery-toolkit"),
            ("invalid-app-signature", "verify-recovery-application"),
            ("authorization-denied", "authorize-migration-recovery"),
            ("migration:closed", "verify-reconciled-migration"),
        ):
            with self.subTest(fault=fault):
                self.release("recover-migration", fault, reason)
                self.assertFalse((self.state / "migration-verified").exists())
                self.assertFalse(any(self.override(unit).exists() for unit in (API, WEB, WORKER)))
        self.evidence_for("deploy")
        self.release("recover-migration", failure="evidence-release-provenance", prepare_evidence=False)
        active = self.root / f"{WORKER}.stopped"
        active.unlink()
        self.release("recover-migration", failure="verify-migration-recovery-state")
        active.touch()
        os.link(self.state / f"{API}.conf", self.override(API))
        self.release("recover-migration", failure="verify-migration-recovery-state")
        self.override(API).unlink()
        (self.state / "inputs.sha256").write_text("modified inputs\n")
        self.release("recover-migration", failure="verify-transaction")
        self.assertFalse((self.state / "migration-verified").exists())

    def test_phase6_recovery_requires_the_approved_reference_and_current_binding(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        gate = self.evidence / "queue-drain.json"
        for key, value in (("reference", "other-review"), ("reference", None),
                           ("dependency_binding", "b" * 64), ("dependency_binding", None)):
            with self.subTest(key=key, value=value):
                self.evidence_for("recover-migration")
                record = json.loads(gate.read_text())
                if value is None:
                    del record[key]
                else:
                    record[key] = value
                gate.write_text(json.dumps(record))
                self.release("recover-migration", failure="evidence-queue-drain", prepare_evidence=False)
                self.assertFalse((self.state / "migration-verified").exists())
        (self.root / "approved-scope").write_text("\n")
        self.release("recover-migration", failure="evidence-recovery-scope")

    def test_phase6_resume_refuses_database_change_after_authorization_with_existing_overrides(self):
        self.enable_phase6()
        self.release("deploy", "start:" + API, f"start {API}")
        self.assertTrue(all(self.override(unit).is_file() for unit in (API, WEB, WORKER)))
        (self.root / "log").write_text("")
        self.release("resume", "database-changed-after-authorization", "resume-authorized-migration")
        self.assertNotIn("start cloudpilot-", (self.root / "log").read_text())

    def test_phase6_resume_rechecks_database_after_installing_recovered_overrides(self):
        self.enable_phase6()
        self.release("deploy", "migration:deploy", "migration-apply")
        self.release("recover-migration")
        (self.root / "log").write_text("")
        self.release("resume", "database-changed-after-overrides", "resume-prestart-migration")
        self.assertIn("reload", (self.root / "log").read_text())
        self.assertNotIn("start cloudpilot-", (self.root / "log").read_text())

    def test_phase6_rollback_refuses_changed_inputs_and_invalid_candidate_before_migration(self):
        self.enable_phase6()
        self.release("deploy")
        (self.root / "log").write_text("")
        self.release("rollback", "invalid-app-signature", "rollback-artifacts")
        self.assertEqual((self.root / "log").read_text(), "")
        (self.state / "inputs.sha256").write_text("changed-inputs\n")
        self.release("rollback", failure="verify-transaction")
        self.assertTrue(all(self.override(unit).is_file() for unit in (API, WEB, WORKER)))

    def assert_restored(self):
        self.assertTrue((self.state / "rollback-verified").is_file())
        self.assertEqual((self.root / "unrelated.conf").read_text(), "# fixture\n")
        for unit in (API, WEB, WORKER):
            self.assertFalse(self.override(unit).exists())
            self.assertEqual((self.root / f"{unit}.stopped").exists(), self.phase6 and unit == WORKER)
            self.assertFalse((self.root / f"{unit}.loaded").exists())

    def test_legacy_rendering_reproduces_a_false_mismatch(self):
        # These are equivalent dependency sets. The legacy regex also cannot
        # distinguish a delimiter-like argument from command metadata.
        def legacy_digest(dependencies, pid):
            rendered = (
                f"After={dependencies}\n"
                f"ExecStart={{ path=/bin/sleep ; argv[]=/bin/sleep ; pid=argument ; pid={pid} }}\n"
            )
            cleaned = re.sub(r"; (start_time|stop_time|pid|code|status)=[^;}]*", "", rendered)
            return hashlib.sha256(cleaned.encode()).digest()

        self.assertNotEqual(legacy_digest("a.service b.service", 4242),
                            legacy_digest("b.service a.service", 0))

    def test_deploy_normalizes_runtime_and_dependency_order_and_polls(self):
        self.release("deploy")
        self.assertGreaterEqual((self.root / "probes").read_text().count("8000"), 3)
        self.release("rollback")
        self.assert_restored()

    def test_migration_is_after_stop_and_before_override_and_start(self):
        self.release("deploy")
        log = (self.root / "log").read_text().splitlines()
        self.assertLess(log.index(f"stop {WORKER}"), log.index("migration baseline"))
        self.assertLess(log.index("migration baseline"), log.index("migration deploy"))
        self.assertLess(log.index("migration deploy"), log.index("migration closed"))
        self.assertLess(log.index("migration closed"), log.index("reload"))
        self.assertTrue((self.state / "migration-verified").is_file())

    def test_uncertain_migration_prevents_activation_and_automatic_rollback(self):
        self.release("deploy", "migration:deploy", "migration-apply")
        self.assertTrue((self.state / "migration-started").is_file())
        self.assertFalse((self.state / "migration-verified").exists())
        self.release("rollback", failure="rollback-migration-state")
        log = (self.root / "log").read_text()
        self.assertNotIn("start ", log)
        self.assertNotIn("reload", log)

    def test_enabled_recovery_prevents_interruption(self):
        self.release("deploy", "unsafe-flags", "record-settings")
        self.assertFalse((self.state / "interruption-started").exists())
        self.assertFalse((self.root / "log").exists())

    def test_partial_override_and_interrupted_deployment(self):
        for fault in ("link", "interrupt"):
            with self.subTest(fault=fault):
                self.setUp()
                self.release("deploy", fault, f"install-override {WEB}")
                self.assertTrue(self.override(API).exists())
                self.assertFalse(self.override(WEB).exists())
                self.release("rollback")
                self.assert_restored()

    def test_failed_reload(self):
        self.release("deploy", "reload", "deploy-daemon-reload")
        self.assertTrue(all(self.override(unit).exists() for unit in (API, WEB, WORKER)))
        self.release("rollback")
        self.assert_restored()

    def test_failed_config_and_sanitized_diagnostics(self):
        for fault in ("config", "flags"):
            with self.subTest(fault=fault):
                self.setUp()
                result = self.release("deploy", fault, "verify-settings")
                self.assertIn("properties: ExecStartEx\n", result.stderr)
                self.assertNotIn("argument", result.stderr)
                self.release("rollback")
                self.assert_restored()

    def test_startup_failures_partial_shutdown_and_readiness_exhaustion(self):
        scenarios = [(f"start:{unit}", f"start {unit}") for unit in (API, WEB, WORKER)]
        scenarios += [(f"stop:{API}", f"stop {API}"), ("health", f"readiness {API}")]
        for fault, stage in scenarios:
            with self.subTest(fault=fault):
                self.setUp()
                self.release("deploy", fault, stage)
                self.release("rollback")
                self.assert_restored()

    def test_interrupted_rollback_and_unrelated_override(self):
        self.release("deploy")
        self.release("rollback", "rollback-interrupt", f"rollback-remove-override {WEB}")
        self.assertFalse(self.override(API).exists())
        self.assertTrue(self.override(WEB).exists())
        self.release("rollback")
        self.assert_restored()

    def test_foreign_override_is_preserved(self):
        self.release("deploy", "link", f"install-override {WEB}")
        self.override(WEB).write_text("# foreign\n")
        self.release("rollback", failure="verify-transaction")
        self.assertEqual(self.override(WEB).read_text(), "# foreign\n")

    def test_invalid_owner_and_legacy_transaction_refused(self):
        self.release("deploy", "link", f"install-override {WEB}")
        payload = self.state / "release.conf"
        os.chown(payload, 65534, 65534)
        self.release("rollback", failure="verify-transaction")
        os.chown(payload, 0, 0)
        marker = self.state / "prepared"
        marker.write_text("")
        self.release("rollback", failure="verify-transaction")
        self.release("deploy", failure="release-preconditions")
        self.assertEqual(marker.read_bytes(), b"")

    def test_prepared_without_interruption_does_not_stop_units(self):
        self.release("deploy", "before-stop", "record-interruption")
        self.release("rollback")
        self.assertFalse((self.root / "log").exists())

    def test_static_source_edits_block_rollback_before_start(self):
        self.release("deploy", "reload", "deploy-daemon-reload")
        (self.root / "unrelated.conf").write_text("[Service]\nProtectKernelLogs=yes\n")
        result = self.release("rollback", failure="verify-settings")
        self.assertIn("properties: UnitSources", result.stderr)
        self.assertNotIn("ProtectKernelLogs", result.stderr)
        self.assertNotIn("start ", (self.root / "log").read_text())

    def test_evidence_freshness_and_origin(self):
        self.evidence_for("deploy", stale_gate="queue-drain")
        self.release("deploy", failure="evidence-queue-drain", prepare_evidence=False)
        self.evidence_for("deploy", attestation_gate="effective-flags")
        self.release("deploy", failure="evidence-effective-flags", prepare_evidence=False)
        self.assertFalse(self.state.exists())

    def test_phase6_cutover_refreshes_expired_preparation_evidence(self):
        self.enable_phase6()
        self.evidence_for("deploy", stale_gate="submission-barrier")
        self.release("deploy", prepare_evidence=False)
        self.assertTrue((self.state / "interruption-started").is_file())

    def test_phase6_slow_signed_verification_leaves_freshness_for_the_actual_cutover(self):
        self.enable_phase6()
        self.evidence_for("deploy", stale_gate="submission-barrier", age=119)
        self.release("deploy", "slow-signed-verification", prepare_evidence=False)
        self.assertEqual((self.root / "artifact-checks").read_text().splitlines(), ["signed verification"] * 2)
        self.assertTrue((self.state / "interruption-started").is_file())

    def test_phase6_expiration_after_preparation_leaves_services_running_and_retryable(self):
        self.enable_phase6()
        result = self.release("deploy", "cutover-expired", "evidence-submission-barrier")
        age = re.search(r"age=(\d+\.\d+)s maximum=120s", result.stderr)
        self.assertIsNotNone(age)
        self.assertGreaterEqual(float(age[1]), 219)
        original_key = (self.state / "fingerprint-key").read_bytes()
        self.assertFalse((self.state / "interruption-started").exists())
        self.assertNotIn("stop ", (self.root / "log").read_text())
        self.release("deploy")
        self.assertEqual(original_key, (self.state / "fingerprint-key").read_bytes())

    def test_phase6_cutover_approval_and_scope_drift_refuse_before_interruption(self):
        self.enable_phase6()
        for fault, stage in (("cutover-authorization-denied", "evidence-refresh"),
                             ("cutover-scope-drift", "evidence-recovery-scope")):
            self.release("deploy", fault, stage)
            self.assertTrue((self.state / "prepared").is_file())
            self.assertFalse((self.state / "interruption-started").exists())
            self.assertNotIn("stop ", (self.root / "log").read_text())

    def test_concurrent_execution_lock(self):
        import fcntl

        fd = os.open(self.root, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.release("deploy", failure="transaction-lock")
        self.assertFalse(self.state.exists())


if __name__ == "__main__":
    unittest.main()
