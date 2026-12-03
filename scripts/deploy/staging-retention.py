#!/usr/bin/env python3
"""iDepot staging-only retention. Read-only unless --execute is supplied."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

ROOT = Path("/home/lightworld/webapps/idepot-staging")
REPO = "christianagbotah/idepot"
TRUSTED_UID = 0
SHORT = re.compile(r"[0-9a-f]{7,40}")
FULL = re.compile(r"[0-9a-f]{40}")
HASH = re.compile(r"[0-9a-f]{64}")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def inside(path, parent):
    return path == parent or parent in path.parents


def trusted(path, directory=False):
    st = path.lstat()
    require(path.resolve() == path and st.st_uid == TRUSTED_UID and not st.st_mode & 0o022,
            "untrusted path: " + str(path))
    require(stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode),
            "unexpected path type: " + str(path))
    return path


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def read_state(root):
    state = {}
    for line in trusted(root / ".deploy-state").read_text().splitlines():
        key, sep, value = line.partition("=")
        require(sep and key in ("current", "previous", "deployed_at") and key not in state,
                "invalid deploy state")
        state[key] = value
    current, previous = state.get("current", ""), state.get("previous", "")
    require(SHORT.fullmatch(current), "invalid current identity")
    require(SHORT.fullmatch(previous) and current != previous,
            "no independently recorded previous known-good release; retain all")
    require((root / "current").is_symlink(), "missing current symlink")
    require((root / "current").resolve() == root / "releases" / current,
            "current link/state mismatch")
    for name in (current, previous):
        trusted(root / "releases" / name, directory=True)
        marker = trusted(root / ".verified-releases" / name)
        require(marker.read_text().strip() == name, "missing known-good health marker")
    return current, previous


def inventory(candidate):
    """Require every regular file to match the immutable packaged manifest."""
    manifest = trusted(candidate / "SHA256SUMS")
    expected = {}
    for line in manifest.read_text().splitlines():
        m = re.fullmatch(r"([0-9a-f]{64})  (\./[^\r\n]+)", line)
        require(m, "unrecognized manifest record")
        rel = Path(m[2])
        require(not rel.is_absolute() and ".." not in rel.parts and rel not in expected,
                "unsafe/duplicate manifest entry")
        expected[rel] = m[1]
    actual = set()
    for directory, dirs, files in os.walk(candidate, followlinks=False):
        for name in dirs + files:
            p = Path(directory) / name
            if p.is_symlink():
                require(inside(p.resolve(strict=True), candidate),
                        "external or dangling symlink in release")
                continue
            st = p.lstat()
            require(st.st_uid == TRUSTED_UID and not st.st_mode & 0o022,
                    "release contents are not immutable to non-root users")
            require(not os.path.ismount(p), "nested mounted storage")
            if stat.S_ISDIR(st.st_mode):
                continue
            require(stat.S_ISREG(st.st_mode), "special file in release")
            rel = p.relative_to(candidate)
            if rel == Path("SHA256SUMS"):
                continue
            require(rel in expected and sha(p) == expected[rel],
                    "unmanifested or changed file: " + str(rel))
            actual.add(rel)
    require(actual == set(expected), "manifest inventory mismatch")
    return sha(manifest)


def inactive(root, candidate):
    # Inspect mountinfo including bind mounts, and reject references from other
    # staging paths. lsof +D checks descriptors, executable, cwd and mappings.
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4])
        require(not inside(Path(mount), candidate), "mounted release")
    for directory, dirs, files in os.walk(root, followlinks=False):
        if inside(Path(directory), candidate):
            dirs[:] = []
            continue
        for name in dirs + files:
            p = Path(directory) / name
            if p.is_symlink():
                require(not inside(p.resolve(), candidate), "release has a live symlink reference")
    result = subprocess.run(["lsof", "-nP", "+D", str(candidate)],
                            capture_output=True, text=True, timeout=90)
    require(result.returncode == 1 and not result.stdout.strip() and not result.stderr.strip(),
            "open release reference or incomplete lsof check")


def verify_recovery(root, candidate, manifest_hash):
    """A root-managed receipt attests restore and external dependency review.
    Re-download the durable release asset and independently hash its bytes.
    No Actions artifacts or historical fork releases are accepted.
    """
    evidence = trusted(root / ".retention-evidence" / (candidate.name + ".json"))
    require(not evidence.stat().st_mode & 0o077, "receipt must be private")
    proof = json.loads(evidence.read_text())
    full = proof.get("commit", "")
    tag, asset = proof.get("tag", ""), proof.get("asset", "")
    digest = proof.get("archive_sha256", "")
    require(proof.get("repository") == REPO and FULL.fullmatch(full)
            and full.startswith(candidate.name) and HASH.fullmatch(digest)
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", tag)
            and asset == "release-" + candidate.name + ".tar.gz"
            and proof.get("manifest_sha256") == manifest_hash
            and proof.get("restore_verified") is True
            and proof.get("external_references_reviewed") is True
            and proof.get("backup_and_rollback_verified") is True,
            "missing or invalid restoration/ownership receipt")
    provenance = trusted(candidate / "PROVENANCE.txt").read_text()
    require(re.search(r"(?m)^  commit\s*:\s*" + full + r"\s*$", provenance),
            "release provenance mismatch")
    release = json.loads(subprocess.check_output(
        ["gh", "release", "view", tag, "--repo", REPO, "--json", "tagName,isDraft,assets"],
        text=True, timeout=30))
    require(release.get("tagName") == tag and release.get("isDraft") is False
            and sum(a.get("name") == asset for a in release.get("assets", [])) == 1,
            "durable published recovery asset not found")
    # Stream rather than retaining another large archive on the VPS.
    command = ["gh", "release", "download", tag, "--repo", REPO, "--pattern", asset, "--output", "-"]
    with subprocess.Popen(["timeout", "300", *command], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        h = hashlib.sha256()
        for block in iter(lambda: proc.stdout.read(1024 * 1024), b""):
            h.update(block)
        require(proc.wait() == 0 and h.hexdigest() == digest, "remote artifact checksum mismatch")


def audit(root, record):
    from datetime import datetime, timezone
    path = root / ".retention-audit.jsonl"
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "a") as log:
        st = os.fstat(log.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == TRUSTED_UID and not st.st_mode & 0o077 and st.st_nlink == 1,
                "untrusted audit log")
        log.write(json.dumps({"utc": datetime.now(timezone.utc).isoformat(), **record}) + "\n")
        log.flush()
        os.fsync(log.fileno())


def main(execute=False):
    require(os.geteuid() == TRUSTED_UID, "root required for complete process and ownership inspection")
    if not ROOT.exists():
        print(json.dumps({"status": "no staging deployment", "removed": []}))
        return 0
    trusted(ROOT, directory=True)
    fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    removed, retained = [], []
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        releases = trusted(ROOT / "releases", directory=True)
        current, previous = read_state(ROOT)
        for p in sorted(releases.iterdir()):
            if p.name in (current, previous):
                continue
            try:
                require(SHORT.fullmatch(p.name) and p.is_dir(), "unknown release entry")
                trusted(p, directory=True)
                manifest = inventory(p)
                inactive(ROOT, p)
                verify_recovery(ROOT, p, manifest)
                # Re-check state and process references immediately before removal.
                require(read_state(ROOT) == (current, previous), "deploy state changed")
                inactive(ROOT, p)
                if execute:
                    require(shutil.rmtree.avoids_symlink_attacks, "unsafe filesystem removal implementation")
                    allocated = sum(q.lstat().st_blocks * 512 for q in p.rglob("*") if not q.is_symlink()) + p.stat().st_blocks * 512
                    audit(ROOT, {"event": "verified-removal-start", "release": p.name, "allocated_bytes_estimate": allocated})
                    shutil.rmtree(p)
                    removed.append(p.name)
                    audit(ROOT, {"event": "removed", "release": p.name, "allocated_bytes_estimate": allocated})
                    print(json.dumps({"removed_release": p.name, "verified_archive": True, "allocated_bytes_estimate": allocated}), flush=True)
                else:
                    retained.append({"release": p.name, "reason": "dry-run: verified eligible"})
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
                retained.append({"release": p.name, "reason": str(exc)})
        print(json.dumps({"mode": "execute" if execute else "dry-run",
                          "current": current, "previous": previous,
                          "removed": removed, "retained": retained}), flush=True)
        return 1 if any(not x["reason"].startswith("dry-run:") for x in retained) else 0
    finally:
        os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    try:
        sys.exit(main(args.execute))
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        print(json.dumps({"status": "blocked", "reason": str(exc)}), file=sys.stderr)
        sys.exit(1)
