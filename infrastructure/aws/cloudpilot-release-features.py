#!/usr/bin/env python3
"""Approved operational feature activations bound to a signed console release.

The signed release baseline keeps every gated feature flag at its disabled
value. Operators may approve a bounded set of operational features per release
through a root-owned ``feature-activations.json`` file inside the release
inputs directory. The file is fingerprinted with the other release inputs,
bound to the exact release commit, and carries an authorization reference.
It approves effective flag values only; it never authorizes maintenance-time
recovery mutations, which remain gated by durable admission, fence state,
service authorization and workload eligibility.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

POLICY_NAME = "feature-activations.json"
POLICY_MAX = 64 * 1024
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
COMMIT = re.compile(r"[a-f0-9]{40}")
RECORDED_AT = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})")
REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._:/@-]{0,127}")

ROLES = ("api", "web", "worker")

# Feature flags each role's release verifiers gate. A flag may be approved at
# "true" only when it appears here for that role. Flags outside this map keep
# their baseline requirement and can never be activated by this policy.
APPROVABLE = {
    "api": {"AWS_INVENTORY_ENABLED", "MANUAL_RECOVERY_ENABLED"},
    "web": set(),
    "worker": {"MANUAL_RECOVERY_ENABLED", "HEALTH_MONITORING_ENABLED", "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"},
}

# Flags that must remain disabled on every release. Automatic recovery needs
# an independent authorization outside this policy, and the public Persona
# assistant must stay available on every activation.
NEVER_APPROVABLE = {"AUTO_RECOVERY_ENABLED", "PERSONA_ASSISTANT_READ_ONLY"}


def _read_policy(path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("unsafe feature activation policy") from error
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == 0
                and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1):
            raise ValueError("unsafe feature activation policy")
        if info.st_size > POLICY_MAX:
            raise ValueError("oversized feature activation policy")
        raw = file.read(POLICY_MAX + 1)
    if len(raw) > POLICY_MAX:
        raise ValueError("oversized feature activation policy")
    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (ValueError, RecursionError) as error:
        raise ValueError("malformed feature activation policy") from error


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate feature activation key")
    return result


def validate_assignments(raw):
    """Validate an activations mapping and return {role: {flag: "true"}}."""
    if not isinstance(raw, dict):
        raise ValueError("invalid feature activations")
    approved = {}
    for role, flags in raw.items():
        if role not in ROLES or not isinstance(flags, dict):
            raise ValueError("invalid feature activation role")
        for flag, value in flags.items():
            if (not isinstance(flag, str) or flag in NEVER_APPROVABLE
                    or flag not in APPROVABLE[role] or value != "true"):
                raise ValueError("unapproved feature activation")
        approved[role] = dict(flags)
    return approved


def validate(document, commit):
    """Validate a parsed policy document bound to ``commit``."""
    if (not isinstance(document, dict)
            or set(document) != {"schema", "release", "authorization", "activations"}):
        raise ValueError("invalid feature activation policy")
    if type(document["schema"]) is not int or document["schema"] != 1:
        raise ValueError("unsupported feature activation schema")
    if not isinstance(document["release"], str) or not COMMIT.fullmatch(document["release"]) \
            or document["release"] != commit:
        raise ValueError("feature activation release mismatch")
    authorization = document["authorization"]
    if (not isinstance(authorization, dict)
            or set(authorization) != {"id", "reference", "recorded_at"}
            or not isinstance(authorization["id"], str)
            or not UUID.fullmatch(authorization["id"])
            or not isinstance(authorization["reference"], str)
            or not REFERENCE.fullmatch(authorization["reference"])
            or not isinstance(authorization["recorded_at"], str)
            or not RECORDED_AT.fullmatch(authorization["recorded_at"])):
        raise ValueError("invalid feature activation authorization")
    activations = document["activations"]
    if not isinstance(activations, list):
        raise ValueError("invalid feature activations")
    merged = {}
    for entry in activations:
        if not isinstance(entry, dict) or set(entry) != {"role", "flag", "value"}:
            raise ValueError("invalid feature activation entry")
        role, flag, value = entry["role"], entry["flag"], entry["value"]
        if not isinstance(role, str) or not isinstance(flag, str):
            raise ValueError("invalid feature activation entry")
        if role in merged and flag in merged[role]:
            raise ValueError("duplicate feature activation")
        merged.setdefault(role, {})[flag] = value
    return validate_assignments(merged)


def activations(directory, commit):
    """Approved {role: {flag: value}} for ``directory`` bound to ``commit``.

    Returns an empty mapping when no policy file exists, preserving the
    baseline requirement that every gated flag remain disabled.
    """
    document = _read_policy(Path(directory) / POLICY_NAME)
    if document is None:
        return {}
    return validate(document, commit)


def previous_activations(directory, commit, state_root="/var/lib"):
    """Read the previous transaction-bound feature policy."""
    if not COMMIT.fullmatch(commit):
        raise ValueError("invalid previous release commit")

    directory = Path(directory)
    state = Path(state_root) / f"cloudpilot-release-phase6-{commit}"
    policy = directory / POLICY_NAME

    def private_directory(path):
        info = path.lstat()
        if not (stat.S_ISDIR(info.st_mode)
                and info.st_uid == 0
                and stat.S_IMODE(info.st_mode) == 0o700):
            raise ValueError("unsafe previous release directory")

    def private_bytes(path, limit):
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not (stat.S_ISREG(info.st_mode)
                    and info.st_uid == 0
                    and stat.S_IMODE(info.st_mode) == 0o600
                    and info.st_nlink == 1):
                raise ValueError("unsafe previous release input")
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("oversized previous release input")
        return raw

    # A legacy release without Phase 6 inputs or transaction
    # cannot carry approved Phase 6 feature activations.
    if not os.path.lexists(directory) and not os.path.lexists(state):
        return {}

    private_directory(directory)
    private_directory(state)

    private_bytes(state / "migration-verified", 1024)

    fingerprints = private_bytes(
        state / "inputs.sha256", 1024 * 1024
    ).decode("utf-8")

    suffix = "  " + str(policy)
    entries = [
        line for line in fingerprints.splitlines()
        if line.endswith(suffix)
    ]

    try:
        raw = private_bytes(policy, POLICY_MAX)
    except FileNotFoundError:
        if entries:
            raise ValueError("previous feature policy missing")
        return {}

    expected = hashlib.sha256(raw).hexdigest() + suffix
    if entries != [expected]:
        raise ValueError("previous feature policy fingerprint mismatch")

    return validate(
        json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object),
        commit,
    )


# Gated flags each unit role must keep at approved values. Mirrors the
# disabled-flag map used by the release runner's fingerprint verifier.
UNIT_FLAGS = {
    "api": {"AWS_INVENTORY_ENABLED", "AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED"},
    "web": {"PERSONA_ASSISTANT_READ_ONLY"},
    "worker": {"AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED",
               "HEALTH_MONITORING_ENABLED", "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"},
}

ENV_ENTRY = re.compile(r"([A-Za-z_][A-Za-z_0-9]*)=([A-Za-z0-9_.,:/@%+?&=~-]*)")
ENV_FILE_MAX = 1024 * 1024


def _environment_file_flags(path, optional, disabled, effective):
    try:
        with open(path, "rb") as source:
            raw = source.read(ENV_FILE_MAX + 1)
    except FileNotFoundError as error:
        if optional:
            return
        raise ValueError("missing environment file") from error
    if len(raw) > ENV_FILE_MAX:
        raise ValueError("oversized environment file")
    for line in raw.decode("utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        entry = ENV_ENTRY.fullmatch(line)
        if not entry:
            raise ValueError("unsupported environment file syntax")
        name, value = entry.groups()
        if name in disabled:
            effective[name] = value


def effective_unit_flags(role, environment, environment_files):
    """Effective gated flag values for one unit, in EnvironmentFile order.

    ``environment_files`` holds ``[path, optional]`` entries.
    """
    disabled = UNIT_FLAGS.get(role, set())
    effective = {}
    if not disabled:
        return effective
    for entry in environment or []:
        name, _, value = entry.partition("=")
        if name in disabled:
            effective[name] = value
    for path, optional in environment_files:
        _environment_file_flags(path, bool(optional), disabled, effective)
    return effective


def _unit_properties(dump_path):
    properties = {}
    with open(dump_path, "rb") as source:
        for line in source:
            reply = json.loads(line)
            if reply.get("type") != "a{sv}" or len(reply.get("data", [])) != 1:
                raise ValueError("unexpected properties signature")
            properties.update(reply["data"][0])
    return properties


def _release_env_files(environment_files, old_overlay, new_overlay):
    entries = [list(entry) for entry in environment_files]
    paths = [entry[0] for entry in entries]
    if new_overlay in paths:
        return entries
    if old_overlay and old_overlay in paths:
        return [[new_overlay if entry[0] == old_overlay else entry[0], entry[1]]
                for entry in entries]
    return entries + [[new_overlay, False]]


def check_effective(directory, commit, dump_dir, approved=None):
    """Verify gated flags against the candidate policy before interruption.

    ``dump_dir`` holds ``<role>.dump`` busctl property dumps and
    ``<role>.overlays`` files (previous overlay path, then candidate overlay
    path) for each unit. The candidate overlay is substituted for the
    previous one so effective flags match the post-switch configuration.
    """
    if approved is None:
        approved = activations(directory, commit)
    dump_dir = Path(dump_dir)
    for role in ROLES:
        disabled = UNIT_FLAGS.get(role, set())
        if not disabled:
            continue
        properties = _unit_properties(dump_dir / f"{role}.dump")
        environment = properties.get("Environment", {}).get("data") or []
        environment_files = properties.get("EnvironmentFiles", {}).get("data") or []
        unset = set(properties.get("UnsetEnvironment", {}).get("data") or [])
        overlays = (dump_dir / f"{role}.overlays").read_text().splitlines()
        old_overlay = overlays[0] if overlays else ""
        new_overlay = overlays[1] if len(overlays) > 1 else ""
        paths = _release_env_files(environment_files, old_overlay, new_overlay)
        effective = effective_unit_flags(role, environment, paths)
        role_approved = approved.get(role, {})
        for name in sorted(disabled):
            expected = role_approved.get(name, "false")
            actual = effective.get(
                name, "false" if name == "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED" else None)
            if actual != expected or name in unset:
                raise ValueError("unsafe effective feature flags")
    return approved


if __name__ == "__main__":
    try:
        if os.geteuid() != 0 or len(sys.argv) != 5 or sys.argv[1] != "check-effective":
            raise ValueError("feature policy check requires root and check-effective arguments")
        check_effective(sys.argv[2], sys.argv[3], sys.argv[4])
    except (OSError, ValueError, TypeError, KeyError):
        sys.exit("NO-GO [feature-policy]")
