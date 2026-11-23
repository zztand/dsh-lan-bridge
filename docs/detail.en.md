# LAN task bridge

Hand a task — prompt plus its files — to another computer's DSH on your LAN, and get the answer and the produced files back inside the same conversation. The target machine only needs this same plugin installed: no pairing codes, no YAML editing, no npm dependencies.

## Usage

Just say it in any conversation on the controlling machine:

> Hand this task to the other computer: merge the three spreadsheets in `D:\paper\data` into one workbook and save an .xlsx.

DSH then calls `lan_dispatch` and:

1. **Picks up the files itself**: the model finds the paths you mentioned or that the task needs (files or whole folders) and puts them in `files`; they are streamed with sha256 verified on both ends. You do not have to choose files in a panel.
2. **Pops a chooser** when you did not name a host, listing what was discovered on the LAN (name, IP, port, idle/busy); you pick one and confirm.
3. If files are attached, asks whether to **transfer over the network** or **copy them by USB first**.
4. Network path: creates the job, streams the files, and the target starts working.
5. **Progress lives in the DSH sidebar** (`局域网派活` panel), not a browser tab: a byte-accurate bar with speed/ETA for the upload, then an indeterminate bar with *remote elapsed time, tool call count and a live activity feed* (what the remote agent is doing right now, refreshed every ~1.5 s).
6. When the remote agent finishes, artifacts are pulled into `%USERPROFILE%\.dsh\dsh-lan\out\<label>-<id8>\` and the **answer text is injected back into the conversation** — whether the job took 3 minutes or 3 hours.

Blocking is capped at 90 seconds: quick jobs return their answer in the same turn, longer ones hand off to the background and report back automatically. `wait: false` forces the asynchronous path from the start.

## USB / large-file flow

When the payload is big or the network is not reachable:

- Ask for a package; the plugin writes `manifest.json` (sha256 per file) + `prompt.txt` + `files/` + a how-to-run note.
- Copy the folder to the target machine (USB, shared folder, RDP clipboard).
- Import it from the controlling machine with `lan_import`, or on the target machine itself.

Import verifies **every file's sha256 first** and refuses to start when anything is missing or corrupted, naming the bad file — so a half-copied dataset never wastes a run.

## Tools

| Tool | Purpose |
| --- | --- |
| `lan_scan` | Discover hosts that can take jobs (or probe one IP with `host`) |
| `lan_dispatch` | Choose host → transfer files → run remotely → collect results |
| `lan_jobs` | Check progress, cancel, list history and output folders |
| `lan_prepare` | Build an offline task package with a sha256 manifest |
| `lan_import` | Import an already-copied package, verify integrity, then run |
| `lan_config` | Change machine name, shared `secret`, auto-open panel |

## Installing on both machines

1. Copy the `plugins\dsh-lan-bridge` folder to the target machine.
2. On the target machine ask DSH to install `D:\dsh-lan-bridge` as a local bundle via `plugin_manager`.
3. Restart DSH there. Nothing to configure: it listens on port 19390 and answers UDP discovery on 19389.

Allow it once in Windows Firewall on the **private** network on both machines. Requests are only accepted from private IPv4 sources (10/8, 172.16/12, 192.168/16).

## Security

Scanning or adding a host only sends `/api/hello` (a read-only probe) — it grants nobody any control. What decides who may hand this machine work is the **admission mode** under `Hosts → Security`:

| Mode | Behaviour |
| --- | --- |
| `approve` (default) | An unknown machine gets `403 NEED_APPROVAL` with a request id, and the panel shows a "🔔 N computer(s) asking this machine to work" banner. Approve once and that machine receives a random token; reject and it is refused immediately. The grant persists in `state.json`, so later jobs from the same machine need no prompt. Revoking it invalidates the old token. |
| `code` | The sender must send the 6-digit pairing code shown on this machine (`x-dsh-lan-code`); rotating the code invalidates the old one. |
| `open` | Anyone on the same network may send jobs without credentials (legacy behaviour, red warning in the panel). |

- Tokens are issued per sender id + IP, and `/api/pair/status` only returns them to the same IP and machine id.
- A shared `secret` still applies in every mode: if this machine sets one, the sender must match it or receives `401 BAD_SECRET` — `open` mode does not bypass it.
- Only `/api/hello`, `/api/ping` and `/api/pair/status` skip admission; without that the sender could never learn it needs approval.
- The panel API lives on DSH's own web server (`/dsh-lan/*`) behind DSH authentication; non-GET requests additionally require an `x-dsh-lan-ui: 1` header as CSRF protection.
- Remote work runs in an isolated job directory `%USERPROFILE%\.dsh\dsh-lan\jobs\<jobId>\`; artifacts are everything there except `in/`, logs and `answer.md`. Each remote run mounts the `standard` agent preset (so it has real file/shell tools) and forces approval policy to "never ask", otherwise unattended runs would stall.

## Where files live

| Item | Location |
| --- | --- |
| State (id, name, secret, ports, known hosts) | `%USERPROFILE%\.dsh\dsh-lan\state.json` |
| Log | `%USERPROFILE%\.dsh\dsh-lan\bridge.log` |
| Incoming jobs and artifacts | `%USERPROFILE%\.dsh\dsh-lan\jobs\<jobId>\` |
| Collected results | `%USERPROFILE%\.dsh\dsh-lan\out\<label>-<id8>\` |

## Troubleshooting

- **Sender says "not approved yet"**: that is the default. Approve it once under `LAN Dispatch → Hosts → Security` on this machine (a banner appears at the top), or switch to `code` mode and share the 6 digits, or use `open` only on a network you fully trust.
- **Host not found**: same subnet? DSH running there? Firewall private rule allowed? Otherwise pass its IP to `lan_scan`.
- **Port busy**: the plugin falls back 19390→19399 and 20390→20399; check the log for the actual ports.
- **"No agent available" on the target**: older DSH without `agentLoop` degrades to spawning `dsh headless`, which still produces an answer.
- Details in `%USERPROFILE%\.dsh\dsh-lan\bridge.log`, or ask DSH to show `lan_jobs` history.
