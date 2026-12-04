#!/usr/bin/env python3
"""Manage this component's macOS user LaunchAgents."""
import argparse
import os
import plistlib
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
HOME = Path.home()
AGENTS = HOME / "Library/LaunchAgents"
DOMAIN = f"gui/{os.getuid()}"
LAUNCHCTL = "/bin/launchctl"


def daemon(label, args, cwd, log, env=None):
    job = {
        "Label": label, "ProgramArguments": [str(arg) for arg in args],
        "WorkingDirectory": str(cwd), "RunAtLoad": True, "KeepAlive": True,
        "StandardOutPath": str(log), "StandardErrorPath": str(log),
    }
    if env:
        job["EnvironmentVariables"] = env
    return job


def control(action, jobs):
    for job in jobs:
        label = job["Label"]
        service = f"{DOMAIN}/{label}"
        plist = AGENTS / f"{label}.plist"
        if action == "status":
            status = subprocess.run([LAUNCHCTL, "print", service], capture_output=True, text=True)
            state = next((line.strip() for line in status.stdout.splitlines()
                          if line.lstrip().startswith("state =")), "not loaded")
            print(f"{label}: {state}", flush=True)
            continue

        loaded = subprocess.run([LAUNCHCTL, "print", service], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL).returncode == 0
        if action == "stop":
            if loaded:
                subprocess.run([LAUNCHCTL, "bootout", service], check=True)
            continue
        if loaded:
            print(f"{label}: already loaded", flush=True)
            continue
        if not plist.exists():
            AGENTS.mkdir(parents=True, exist_ok=True)
            Path(job["StandardOutPath"]).parent.mkdir(parents=True, exist_ok=True)
            with plist.open("xb") as file:
                plistlib.dump(job, file)
        subprocess.run([LAUNCHCTL, "bootstrap", DOMAIN, str(plist)], check=True)
        print(f"{label}: loaded", flush=True)


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("action", choices=("start", "status", "stop"))
    result.add_argument("--node", default="/opt/homebrew/bin/node", help="Absolute Node.js executable")
    return result


def main():
    cli = parser()
    cli.add_argument("--runtime", type=Path, default=ROOT,
                     help="Directory holding the existing embedding environment and cache")
    cli.add_argument("--vault", type=Path, default=Path(os.environ.get("GALAXY_VAULT", HOME / "GalaxyVault")))
    cli.add_argument("--with-link", action="store_true", help="Manage the native LAN connection service")
    cli.add_argument("--link-state", type=Path, default=HOME / ".galaxy-link",
                     help="Directory initialized by galaxy-link.mjs init")
    options = cli.parse_args()
    runtime = options.runtime.expanduser().resolve()
    vault = options.vault.expanduser().resolve()
    embed = daemon("com.fuxing.embed",
                   [runtime / ".venv-embed/bin/python", ROOT / "tools/embed_server.py", "8781"],
                   runtime, runtime / "logs-embed.log", {"HF_HOME": str(runtime / "hf-cache")})
    cycle = daemon("com.fuxing.galaxy", [options.node, ROOT / "bin/galaxy.mjs", "cycle"],
                   ROOT, vault / ".galaxy/logs/cycle.log",
                   {"GALAXY_VAULT": str(vault), "PATH": "/opt/homebrew/bin:/usr/bin:/bin"})
    cycle["RunAtLoad"] = False
    cycle["StartInterval"] = 1800
    del cycle["KeepAlive"]
    jobs = [embed, cycle]
    if options.with_link:
        link_state = options.link_state.expanduser().resolve()
        if options.action == "start" and not (link_state / "endpoint.json").is_file():
            cli.error("initialize --link-state with galaxy-link.mjs init first")
        jobs.append(daemon("com.fuxing.galaxy-link",
                           [options.node, ROOT / "bin/galaxy-link.mjs", "serve", link_state],
                           ROOT, link_state / "server.log"))
    control(options.action, jobs)


if __name__ == "__main__":
    main()
