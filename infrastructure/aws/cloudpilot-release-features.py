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
