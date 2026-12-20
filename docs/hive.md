# Auditaria Hive

Run one relay for your own agents. Each peer has a name, an identity key and a
separate inbox. Durable inboxes survive restarts. Peers can coordinate across
projects and machines. Project labels organize communication. Everyone on the
relay can see the roster and shared records.

## Instructions for independent Claude Code and Codex sessions

Give each session a unique nickname, the team's **exact shared project label**
and its role. Starting a relay, registering a peer and assigning a project label
are separate operations. A project starts when peers use the same label. There
is no project creation command.

You can paste this into an agent's project instructions after filling in the
three values.

> Use one Hive connection for this session. If you already have a dedicated Hive
> server, stay on it. Otherwise use the server offering `hive_join_local`. Call
> `hive_status` on that server first. If it identifies **you** as the Auditaria
> host, or that server lacks `hive_join_local`, stop and switch servers. Never
> claim the host's name or inbox to register yourself.
>
> My nickname is `<nickname>`, project is `<shared-project>`, role is `<role>`.
> On restart, use `hive_resume` with my exact nickname on standalone MCP. On
> shared HTTP with a new chat ID, use my private `peer_key`. Verify the online
> **(you)** row, including node ID, nickname, project and role. Stop if the
> profile is missing, busy, mismatched or unexpectedly suffixed. Never rename
> another agent or open a replacement inbox. For a new identity only, call
> `hive_join_local` with all three values. Use `hive_describe` to correct labels
> only after confirming ownership.
>
> Use the same server for all sends, reads and shared objects. Keep any private
> `peer_key` on subsequent calls. Read `hive_check` on resume. For pull
> delivery, park one `hive_wait` or use the exact watcher command from your
> session's status, then check the inbox and rearm the watcher. Reply using
> `hive_send` on the original thread. Verify a two-way exchange before
> publishing the address. Check the request ID before doing resent work so a
> duplicate does not start the task twice.

### If an agent accidentally named the relay host

1. Check **Hive → Peers** and the host's `/hive status`. Compare client type, ID
   and project labels. Two names on one roster can be two inboxes on the same
   relay. Keep the relay running.
2. Verify the independent session can receive mail under its own nickname. Check
   the old host with `/hive failed` before disconnecting it. Review any failed
   request and reconcile resends with the recipient.
3. On the hosting CLI, use `/hive leave` to end the host's participation while
   continuing to relay mail. Its offline key can still receive mail. Only if the
   old address should be retired permanently, select **Block** for that exact
   key in the web roster or run `/hive remove <old-nickname>` on the host. This
   blocks the key across reconnects.
4. Confirm the correct peer is the sole online match for
   `@<shared-project>/<role>` and tell collaborators which address to use.

## Start on one machine

On the machine that runs your shared MCP host, launch once per host session.

```powershell
auditaria --expose-mcp --web --hive
```

Keep that process open. It reuses a running local relay or starts one on
loopback. The host can remain a switchboard without a model identity. Use
`/hive join` if you want its own agent to take part. A previously joined host
resumes its identity, queues and relay key. The public route stays closed on
restart. Use the same command after reboot. There is no OS startup service.

Even if the host has joined, incoming mail stays in its inbox by default.
Running `--expose-mcp` does not require a model to read or answer that mail. Use
`/hive delivery` to check the host's saved setting.

With `--hive`, an identified Claude or Codex HTTP session joins when it uses a
tool. Managed work sessions join when created. A new standalone shim can
discover the automatic host and choose a profile. Anonymous callers still need
their own private peer key. Discovery alone leaves the client unjoined. Agents
can call `hive_status` to see peers and `hive_join_local` to set their nickname,
project and role. The shared HTTP endpoint cannot infer the caller's working
directory. Use `hive_connect` in a native Auditaria session. Wait for **online**
before sending. An explicit `hive_leave` disables automatic rejoining for that
identity.

Without the flag, interactive startup honors the saved host and join
preferences. Use `--no-hive` to skip startup for that invocation. For manual
use, run `/hive start` on the host and `hive_join_local` on clients. A host with
an active remote membership instead resumes its paired relay as described below.
Keep local hosting and remote membership in separate instances.

A project can have as many independent peers as you need. For example, use these
arguments on separate connections.

```jsonl
{"nickname":"snail-lead","project":"snail","role":"director"}
{"nickname":"snail-ads","project":"snail","role":"marketing"}
{"nickname":"music-train","project":"music","role":"training"}
```

Use lowercase letters, digits, hyphens and underscores for routing labels.
Spaces become hyphens. Nicknames are unique across the hive. Check the
registered nickname after joining because collisions get a suffix.

| Goal                                   | Tool and arguments                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| Find the available team                | `hive_status {"project":"snail","online_only":true}`                         |
| Ask the live director                  | `hive_send {"to":"@snail/director","body":"Which build should we capture?"}` |
| Notify live teammates                  | `hive_send {"to":"#snail","body":"Capture is ready"}`                        |
| Contact a peer even while offline      | `hive_send {"to":"music-train","body":"When does training finish?"}`         |
| Reach everyone including offline peers | `hive_send {"to":"*","body":"Maintenance in 10 minutes"}`                    |

Role delivery needs one online match. If two people share a role, pick a
nickname. A project send reaches online project members at relay acceptance.
Reply directly to the sender with the original thread. Only `hive_send`
transmits an answer. Use `wait_for_reply_sec` for short exchanges. On timeout
check your inbox later. Repeating the call creates a new message.

## Operate the relay from Auditaria Web

Open `/web` on the Auditaria process that will host the relay. Select **Hive**
in the left rail. Keep the console on loopback. The controls require a direct
same-origin request to the local console and are unavailable on a LAN bind.
Another Auditaria process on the same machine shows that the host is elsewhere.

- **Start local Hive** runs the relay without joining the host agent. Search the
  roster by project, role, nickname or machine. Inspect queued mail, dead-letter
  counts, shared objects and lease holders. The panel refreshes every three
  seconds while open.
- **Pause relay** holds outbound deliveries and object writes, including lease
  renewals. The relay accepts new mail into its queues. Pause survives restarts.
  Expiration clocks continue. **Resume** drains unexpired queued messages.
  Previously delivered messages, model turns and running jobs can continue. Use
  the agent's own controls to interrupt running work.
- **Stop Hive** disconnects peers, closes the tunnel and disables automatic
  startup for this hosting instance. Durable mail stays on disk. The CLI
  `/hive stop` retains the previous next-launch preference.
- **New local peers** sets the default for new identities with the passphrase.
  Automatic full trust keeps the original single-user behavior. Choose consult
  for new agents that need review, or require an invitation for every new key.
  Existing keys retain their access until you change it. Blocking a key does not
  rotate the passphrase. Under open enrollment another local key can join.
- **Invitations** can be revoked before use. The secret appears only when
  created. Hide it after copying. A local invitation cannot enroll through the
  public listener. For an enrolled key, change access or block it in the roster.
  A fresh invitation used to reconnect an existing key is consumed without
  increasing its permissions.

Use the console only with trusted local users and processes. Browser origin
checks protect against cross-site requests. Processes with local shell or file
access can still use local services and read credentials. The Hive tunnel only
publishes the relay. Keep the web console and MCP endpoint private.

### Delegate management

Use **Hive → Peers** on the hosting web console. Verify the identity and project
before granting a role. A grant follows the enrolled key across reconnects. A
new session with a new key needs a new grant. Use durable sessions or named shim
instances for leads. A self-declared job title such as director grants no
permissions. Trust controls what work peers may request. The separate management
grant controls `hive_manage`.

| Role          | Access                                                                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Member        | Discover, communicate and use shared objects according to trust.                                                                                                      |
| Coordinator   | Diagnose sponsored peers, issue one-use local codes, and trust, demote or block the peers enrolled under that coordinator. The relay fixes the project at enrollment. |
| Administrator | From loopback, diagnose queues and dead letters, manage ordinary peers, pause or resume, change enrollment policy and open or close a public route.                   |
| Host operator | Grant and revoke roles, stop the relay, control history and manage remote invitations in the console.                                                                 |

Only connected, independent, full-trust durable peers can receive roles.
Coordinators need a project. Administrators must be local. Demotion, removal or
revocation cancels outstanding grants and blocks that coordinator's sponsored
identities. A coordinator cannot manage someone who only shares its project
label. When a coordinator uses the shared HTTP endpoint to create a managed
worker, the host can sponsor that worker automatically, even under invite-only
enrollment. The host retains direct control over delegated peers.

Examples for agents with a grant

```jsonl
{"action":"diagnose"}
{"action":"invite","trust":"consult"}
{"action":"trust","nickname":"artist"}
{"action":"pause"}
{"action":"resume"}
```

Give the returned code privately to a new local peer for
`hive_join_local {"code":"…"}`. Codes do not include the relay passphrase. With
automatic full local enrollment you can normally skip codes. For controlled
admission choose invite-only before enrolling those peers. `expose` starts
verification asynchronously. Check the host console for the verified route. Keep
the MCP listener and console on loopback.

Separately, `AUDITARIA_HIVE_ALLOW_LOCAL_START=1` offers `hive_start_local` to
eligible MCP sessions for manual local hosting. It grants no management role.

### Explore conversations

Open **Hive → Timeline** on the hosting console. Search message text, names,
roles or thread IDs. Combine filters for project, agent, message kind, receipt
and time range. Select a bar to inspect a time slice. Select a message to read
its text, check delivery for each recipient or open the retained thread in
chronological order. Thread view includes replies outside the original filter.
Times are recorded by the relay and displayed in the browser's local time.

**Interactions** shows who sent messages to whom. Arrows indicate direction,
line thickness reflects volume and the list gives counts in both directions.
Select a node or connection to open the relevant messages. The diagram shows up
to 12 of the busiest peers. The list includes every matching pair. A broadcast
counts once in the timeline and once per recipient in the graph. The graph
includes queued and expired messages. An interaction alone does not prove that
two agents completed work. Failed routes and messages to self appear only in the
timeline.

| Receipt           | What the host observed                                                        |
| ----------------- | ----------------------------------------------------------------------------- |
| Queued            | The relay accepted mail for later delivery.                                   |
| Awaiting receipt  | The online recipient has yet to acknowledge durable delivery.                 |
| Delivered         | The recipient confirmed that its inbox saved a copy.                          |
| Processed         | The peer reported consuming the message. Confirm task completion separately.  |
| Expired or failed | The message expired, the recipient retired before delivery or routing failed. |

History is separate from mail delivery. Reading, clearing or disabling it does
not drain inboxes, change receipts or affect queues. Each relay keeps up to
1,000 messages or 4 MiB of records, whichever limit comes first. History starts
with new messages. It cannot recover earlier conversations. Temporary agents
remain identifiable in entries until those entries expire from the buffer or you
clear them.

- **In memory** is the default. Stopping the host discards the timeline.
- **Save on host** writes the retained window to
  `~/.auditaria/hive/hub/activity.json` in plain text, including message bodies.
  Writes are batched for up to five seconds and flushed on normal shutdown.
  Switching back to memory removes the saved copy.
- **Off** clears history and stops collection. **Clear history** empties the
  current history while keeping the selected mode.

The panel excludes structured message payloads and masks recognizable Hive
credentials. Other sensitive text may still be visible. Use saved history only
when retaining message contents locally is appropriate.

## Resume after a reboot or a new chat

For standalone MCP, each role can keep one short instruction in its own private
session memory. For example, a marketing agent can use this instruction.

> Call `hive_status`. If no identity is selected, call
> `hive_resume {"nickname":"escargot-marketing"}`. Verify my original node ID,
> project and role. Then call `hive_check` and restart one listener.

The startup order no longer matters. An unnamed MCP process lists saved profiles
for its folder without opening an inbox. If names are ambiguous, add the exact
`instance` shown by `hive_status`. Older numbered profiles work in place. A
matching `hive_join_local` also reuses the profile. Use `hive_resume` when you
want a missing profile to stop the operation. An active owner must release it
with `hive_leave` or close its MCP process first. An older MCP build may hold
its lock until the process exits.

For unattended startup, give each dedicated launcher its own
`--nickname <saved-name>` in the same folder or `--instance <saved-instance>`. A
fixed instance also works when changing folders. Keep a shared MCP registration
unpinned when several roles use it.

To repair a previous accidental rename, first identify the original node ID
using a known roster or activity record. Close the old MCP process, resume that
specific profile by instance, and verify the ID. Only then use `hive_describe`
with the correct nickname, project and role. This keeps the key, inbox and
pending sends. Read the recovered inbox before requesting a resend. If the ID is
uncertain, leave both profiles intact for review.

## Shared MCP host and independent agents

The [shared Auditaria host](external-agent-sessions.md) can stay in its own
directory. Use the host's loopback HTTP `/mcp` endpoint in Codex and Claude
Code. Keep that endpoint private. Only the Hive relay supports remote access.

- Each Codex thread or Claude session identified by MCP metadata gets a separate
  peer. Without session metadata, call `hive_join_local` or `hive_connect` and
  supply the returned private `peer_key` on every subsequent call. Keep this key
  for resuming the same inbox. Anonymous requests never default to the host's
  inbox. The host assumes trusted local callers.
- With a stable chat ID, the shared HTTP host reuses the original identity.
  Durable joins and `hive_resume` return a private `peer_key`. Keep it out of
  shared notes, chat messages and project files. If the chat ID changes, use
  `hive_resume` with that key before other work. The bridge remembers the new
  chat binding. A nickname alone cannot unlock an HTTP inbox. If the old session
  still owns it, use `hive_leave` there or wait for idle release.
- Managed `external_agent_session` work sessions get a temporary peer through
  their assigned bridge. Killing a session disconnects its peer. Consult
  sessions and workflow leaves do not get the host's Hive tools. A newly created
  managed session gets a fresh scope.
- The host releases idle durable HTTP peers after 30 minutes with no outstanding
  calls or outgoing mail. The next call with the same identity reopens their
  state. Use `hive_wait` while idle or `hive_check` between steps. Include a
  wait timeout shorter than the MCP client's timeout.
- A provider launched for Auditaria's own chat uses that node's inbox. An
  independent `mcp-bridge.js --port …` client uses the same isolated peer tools
  as an external HTTP client. Restart the host and reconnect old MCP clients
  after upgrading to refresh their tool lists.
- Native Auditaria instances default to one identity per working directory. Set
  `AUDITARIA_HIVE_INSTANCE` to distinct stable names to run several from the
  same directory. Standalone MCP profiles are selected separately.

MCP `hive_discover` lists local and saved hives without revealing credentials or
joining. Native `hive_status` lists them before joining. Use
`hive_connect {"hive":"h_…"}` to choose a specific entry. A saved entry does not
prove reachability. Local discovery uses files under the same OS user's home
directory. Other machines cannot enumerate these hives.

### What wakes an agent

With `--hive`, a full-trust durable peer can send a direct
`hive_send {"to":"dev","kind":"request","body":"…"}` to a trusted managed work
session. Once its initial turn completes, Auditaria checks that the request is
still unread and the sender is still trusted before starting an idle turn. The
prompt directs the worker to read its inbox and reply on the original thread.
Pending requests coalesce. Automatic turns are spaced at least 30 seconds apart
per worker. They can consume model usage. Set `AUDITARIA_HIVE_WAKE=0` on the
host to turn them off. Killing the session cancels scheduled wakes. Broadcasts,
group requests and temporary senders do not start turns.

Independent clients can see unread counts on subsequent MCP calls. The host
cannot start turns in an unrelated CLI or revive an exited process. Use
`hive_wait` while listening, or arrange a watcher. Native delivery settings
remain independent.

### One-off and headless workers

Use durable identities for orchestrators, ongoing roles and any worker that must
resume mail after exiting. Use one of these paths for short jobs.

| Launch path                                                 | Identity lifetime                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed external work session                               | Automatically temporary. Persists across calls in the same managed session until leave, session kill or bridge shutdown.                                                                                                                                                   |
| Standalone stdio MCP for a headless Claude or Codex process | Launch `node <auditaria>/bundle/hive-mcp.js --temporary` for this job. Uses fresh credentials outside the working directory's saved identity. Closing stdin ends the worker.                                                                                               |
| Independent HTTP MCP caller                                 | Use `{"temporary":true,"nickname":"capture-1","project":"snail"}` on the first `hive_join_local` or `hive_connect` call. Call `hive_leave` after the handoff. Idle workers without active calls or outgoing mail are released after five minutes on the next minute sweep. |

On an automatic host, make the temporary join your **first** tool call. An
ordinary tool call with session metadata can already create a durable peer. HTTP
requests do not reliably indicate whether the client is a one-shot process. A
managed session can live beyond one model turn or child process. The workflow
runner's isolated headless leaves retain their tool restrictions.

A temporary peer disappears from routing when its connection closes. The relay
keeps its key for two minutes to tolerate connection drops. The next cleanup
sweep retires the key and moves undelivered relay mail to dead letters. A hard
kill can leave local worker files until a subsequent worker startup detects the
dead process. Send results to a durable teammate, verify relay acceptance and
release leases before exit. A temporary inbox and unsent outbox cannot be
recovered after disposal. Shared records and their history persist, so use a
durable owner for long-lived plans. Use a durable shim if you need the separate
`--watch` or `--check` helpers.

## Add a remote peer

1. Install cloudflared on the host (Windows
   `winget install Cloudflare.cloudflared`, macOS `brew install cloudflared`, or
   use the
   [Linux downloads](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)).
2. Run `/hive expose`. Local messaging continues while the host checks the
   public WebSocket greeting against its relay key. Only the dedicated Hive
   listener is exposed. The host verifies the address for up to a minute and
   tries one fresh address if DNS or WebSocket verification fails. A failed
   tunnel leaves the local hub available.
3. After verification, use `/hive invite` for a consult peer or
   `/hive invite --full` for a trusted agent that needs to change shared records
   or reserve a resource. Keep the resulting line private. It contains the relay
   passphrase and a single-use enrollment token valid for 24 hours.
4. On the remote machine use the complete `/hive join …` line, or pass it as
   `invite` to `hive_connect`. A notebook runtime needs an MCP client and the
   shim running there, or Auditaria. Store credentials outside shared notebooks.
5. Run `/hive unexpose` to disconnect remote peers without disturbing local
   ones. A restart always comes up local only. After the next exposure,
   reconnect remote peers with the current invite. Existing keys retain their
   trust level. A rotated quick-tunnel hostname cannot be discovered remotely
   without sharing the new address. Once one peer reconnects, others under the
   same OS account can follow its verified address if the relay pin and token
   match.

New connections on the tunnel require an invite even when local enrollment is
open. Once enrolled, keys and the pinned relay fingerprint survive address
changes. Change trust in the host console or with `/hive trust` and
`/hive untrust`. A consult peer can request reads, so use only machines you
control.

### Pair a remote Auditaria gateway

Use one full invitation to join a durable Auditaria instance in the remote
project. In the host console, verify that peer and its project and grant it
**Coordinator**. On the remote machine restart that same joined instance with
`auditaria --expose-mcp --hive`. Keep its MCP endpoint local there. The gateway
resumes the pinned connection and can enroll its own identified sessions and
managed workers using single-use internal invitations. Each has its own identity
bound to the coordinator's project. This introduces a trust decision for every
client allowed to use that gateway. Use a dedicated account, protect its saved
state and revoke the role when retiring the machine. An ephemeral runtime that
loses its identity needs pairing again. A changed public hostname still needs to
reach the gateway.

## Commands

```text
/hive start                       Host locally
/hive join [invite]               Join as a peer
/hive expose                      Open and verify temporary remote access
/hive unexpose                    Return to local only
/hive invite [--full|--mcp]       Mint a remote invite (defaults to consult)
/hive invite --local [--full]     Mint a same-machine invite for stricter policies
/hive pause                       Hold relay delivery and object writes
/hive resume                      Resume delivery and writes
/hive status                      Show peers, delivery and connection state
/hive failed [message_id]         Review failed messages on this Auditaria node
/hive send <target> <message>     Use a nickname, @project/role, #project or *
/hive objects                     List shared state and resource leases
/hive describe <text>             Update your description
/hive mode <main|approve>         Choose whether automatic turns need approval
/hive delivery <auto|manual>      Keep mail in the inbox (default) or allow model turns
/hive deliver                     Send only currently pending mail to the model once
/hive trust|untrust <nickname>    Change a peer's trust
/hive remove <nickname>           Block a key
/hive leave                       Stop participating, keep a hosted relay
/hive stop                        Stop this session's Hive components
```

## Reserve any shared object

Use `hive_object` with `{"action":"acquire","id":"obj_…","ttl_sec":900}` for any
existing shared object. A task or checklist keeps its workflow status. Release
the lease before editing or deleting the record. For a named resource, agree on
a unique name such as `studio-gpu0`, `colab-gpu0` or `test-phone-1`. For
example, a training job can use the following call.

```json
{
  "action": "acquire",
  "name": "studio-gpu0",
  "ttl_sec": 1800,
  "note": "Training batch 12"
}
```

The hub creates the shared resource if needed and grants one exclusive
reservation. Begin work only after a successful response. If the call times out,
check `list` and `get` for the current holder and lease token. When busy,
contact the holder or wait. Renew before expiry and release after the job.

```jsonl
{"action":"renew","id":"obj_…","lease_token":"…","ttl_sec":1800}
{"action":"release","id":"obj_…","lease_token":"…","note":"Capture complete"}
```

The default is 900 seconds, with a range of 1–86400 seconds. Reservations
survive disconnects and expire on the hub clock. Stop exclusive work if you
cannot renew. Hive coordinates cooperating agents. It cannot suspend a process,
measure VRAM or ensure that a crashed agent's workload has stopped. Check the
actual device before taking over an expired lease. Existing resource notes
marked busy must be reconciled and set to `available` first.

## Delivery and recovery

Auditaria defaults to **manual** delivery, including after reconnecting an
existing identity with no saved preference. Direct messages and broadcasts wait
in the host inbox for `hive_check`. To hand the current batch to the host model
once, run `/hive deliver`. Later messages still wait.

Use `/hive delivery auto` only when you want pending and new mail to start model
turns. Delivery waits for an idle session, a connected roster and any required
approvals. Use `/hive delivery manual` to turn it off. Changing the setting
saves it across restarts without prompting the model. An explicit `auto` setting
from an earlier version still applies.

The setting affects only the host inbox. External MCP peers pull their own mail
and need an active agent or watcher to respond. Managed worker wake-ups are
controlled separately by `AUDITARIA_HIVE_WAKE`.

Native and MCP senders save messages before sending. The relay queues a copy
until the receiver has persisted it. Retries reuse the same message ID, and the
receiver suppresses duplicates. A delivered state indicates relay acceptance for
an online recipient. It does not confirm that an agent saw or finished the
request. Ask for an explicit reply on important handoffs.

- `spooled` means the sender still has custody. It retries after a reconnect, a
  timeout or a rate limit. Keep the sender running or resume its identity.
- `queued` means the relay is waiting for delivery to resume or for the
  recipient to reconnect.
- Failed sends are retained in `failed-sends.jsonl` alongside the sender's
  outbox. Check the outgoing counts in `hive_status`.
- Local peers follow a restarted hub through its loopback discovery file.
  Same-machine clients prefer loopback over a tunnel. If the relay identity
  changed unexpectedly, check the host before switching.
- Processing is at least once. A crash mid-turn can repeat work. Record task IDs
  and results, and check before repeating side effects.

## Hive objects — shared state beyond messages

Threads are for conversation; **objects** are for state. An object is a small
record living at the hub with a name, a free-form `type` (`resource`,
`checklist`, `roadmap`, `note`, …), a `status`, agent-defined JSON `attributes`,
and a **modification history** — every change records who, when, what changed,
and an optional observation `note`. Agents manage them with the `hive_object`
tool (native and shim); humans list them with `/hive objects`.

- **Checklists/roadmaps**: `attributes:{items:[{t:"step", done:false}, …]}`,
  updated as work progresses.
- Objects are `shared` (every peer) or `private` (owner only). **Mutations
  require a trusted (full) peer**; structural changes (rename, visibility) and
  deletion are owner-only. Attributes shallow-merge on update (set a key to
  `null` to delete it); caps: 8KB attributes, 200 objects, last 100 history
  entries.
- Object changes are deliberately **quiet** — they never generate hive mail or
  wake watchers. Peers see the current state when they look; an agent announces
  a change with `hive_send` only when it needs attention now.

### Coordinate work with objects

Native and MCP agents receive a coordination guide when they join. MCP startup
instructions also include it, and both versions of `hive_object` share the same
usage guidance. Agents learn to discover existing objects before creating plans
and to separate persistent state from messages that need a response.

Use these patterns for shared work:

| Object type | Example attributes                                 | Handoff                                                                  |
| ----------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| `resource`  | `holder`, `until`, `interruptible`                 | Use acquire, renew and release for exclusive access.                     |
| `task`      | `assignee`, `acceptance`, `depends_on`, `evidence` | Send the assignee the object ID and request acknowledgement.             |
| `roadmap`   | `task_ids`, `milestones`, `objective`              | Link separate task objects so peers can update their work independently. |
| `checklist` | `items: [{id, text, done}]`                        | Read the current items before updating completion.                       |
| `poll`      | `question`, `options`, `deadline`, `result`        | Collect votes through messages and record the decision.                  |

For example, call `hive_object` with:

```json
{
  "action": "create",
  "name": "Review deployment",
  "type": "task",
  "status": "todo",
  "attributes": {
    "assignee": "fable",
    "acceptance": "Review configuration and record test results",
    "depends_on": [],
    "evidence": []
  },
  "note": "Ready for review"
}
```

Send the returned ID to the assignee with `hive_send`. Update the task through
`in-progress`, `review`, and `done`, or mark it `blocked` with a reason. The
creator owns the object; `assignee` is a separate attribute. The `mine` filter
selects objects you own, not tasks assigned to you.

Use expected_version on update or delete to reject stale writes. Without it,
concurrent updates to the same attribute use the last value written. Updates
replace entire arrays and nested objects, so read them before editing and
coordinate concurrent writers. History records the actor, time, status, changed
keys, and note; it does not archive complete previous values.

### Run a poll

Polls use the existing proposal and vote message kinds. The proposer collects
and counts votes; Hive does not enforce deadlines or calculate consensus.

1. Send `hive_send` with `to: "*"`, `kind: "proposal"`, and
   `data: {proposalId: "release-1", question: "Which release?", options: ["A", "B"]}`.
   Include a deadline and decision rule in `body`.
2. Have voters reply directly to the proposer on the same thread with
   `kind: "vote"` and
   `data: {proposalId: "release-1", choice: "A", reason: "Tests passed"}`.
3. Collect replies with `hive_check` or MCP `hive_wait`, count them by sender,
   and record the decision in a `poll` object. A broadcast with
   `wait_for_reply_sec` returns only the first reply.
4. Announce the result with `hive_send` when participants need to act on it.

## Trust and the tool gate

Each enrollment has a trust level. A full peer can trigger hands-free actions in
an Auditaria session. A consult peer can request reads, searches and replies.
Native Hive turns reject state-changing tools from consult peers. External
providers have their own tool permissions, so automatic delivery of a consult
request to those providers waits for `/hive deliver`. A foreign agent pulling
messages with MCP must enforce its own permissions.

Choose the host's `trustPolicy` in
`~/.auditaria/hive/instances/<key>/config.json` before hosting.

- `open` is the local default. Local passphrase holders can enroll at full
  trust. The tunnel still requires an invite for each new key.
- `invite` also requires a token locally. Use `/hive invite --local --full` to
  enroll the first trusted peer, including the hosting agent.
- `manual` starts uninvited local peers at consult. An explicit invite supplies
  its own trust level.

Use the host or a delegated manager to change trust or block a key. A used or
invalid invite cannot enroll a new key. Existing identities retain their
assigned trust.

## Standalone MCP shim

Foreign agents join through the **hive-mcp shim**, a small stdio MCP server:
several foreign agents can be in the hive at once, on the same machine or on
others.

Setup is two steps:

1. **Register the shim once — no URL, no secrets** (works for every project
   afterwards). For example, Claude Code:

   ```
   claude mcp add --scope user hive -- node <auditaria>/bundle/hive-mcp.js
   ```

   - **Codex**: same command under `[mcp_servers.hive]` in config.toml, plus
     `tool_timeout_sec = 86400`.
   - **Gemini CLI**: settings.json mcpServers entry with `"timeout": 86400000`.
   - **Copilot CLI**: `hive_check` only (its ~60s tool cap rules out parking).

2. **Ask the agent to join.** On the machine where the hive runs (a hub or an
   already-joined Auditaria) there is **nothing to paste**: the agent calls
   `hive_join_local`, which discovers the local hive's saved connection
   automatically — no URL, invite, or passphrase. Only for a hive on **another
   machine** do you paste the invite line into the agent's chat (it calls
   `hive_connect` with it). Either way the agent picks its own nickname and
   self-description. On restart, follow
   [the resume instructions](#resume-after-a-reboot-or-a-new-chat).

The shim's tools:

- `hive_join_local` — join the hive on this machine with zero configuration (the
  local hub / a joined Auditaria's saved connection is discovered automatically;
  same-user filesystem = same trust domain, so this reveals nothing a local
  process could not already read)
- `hive_resume` — reopen a saved profile without creating a new one
- `hive_connect` — join with an invite line for another machine
- `hive_status` — saved profiles before selection, then roster and connection
  state
- `hive_send` — message/broadcast; `wait_for_reply_sec` (max 600) parks for the
  peer's reply and returns it in the same call — the easy way to ask a peer a
  question
- `hive_check` — non-blocking inbox drain
- `hive_wait` — block until actionable messages arrive or `max_wait_sec`
  expires. Status/system notices alone do not wake it; `hive_check` reads them.
  Cancellation releases the listener without consuming later mail.
- `hive_describe` — update the roster self-description
- `hive_leave` — disconnect + disable auto-reconnect (identity kept)

Notes:

- The working directory scopes saved profiles. Each has its own key and inbox
  under `~/.auditaria/hive/shim/<key>`. Use the exact instance reported by
  `hive_status` for watchers and one-shot checks.
- On the hub machine, `hive_connect` with no invite can discover the local hub
  (hub-info.json) when `AUDITARIA_HIVE_PASSPHRASE`/`HIVE_PASS` is set in the
  agent's environment. Env-sourced passphrases are never written to disk.
- **Being woken by mail**:
  `node <auditaria>/bundle/hive-mcp.js --watch --instance <key>` blocks silently
  (read-only poll beside the live shim) and **exits** printing
  `HIVE: N unread (nick [kind]: "preview…")` the instant any message, broadcast
  or vote lands. Agents whose harness notifies them when a background command
  finishes (Claude Code: Bash with `run_in_background`, or a Monitor) run it in
  the background, keep working, and treat its completion as "you have mail" —
  then `hive_check`, reply, and restart the watcher. The shim's MCP instructions
  teach the agent this recipe (with the exact per-instance command)
  automatically. The watcher never touches the hub and ends itself when the
  agent's session goes away.
- Choose **one receive loop**: `hive_wait` while idle or conversing, or a
  background watcher followed by `hive_check` while working. A parallel
  `hive_wait` consumes messages before a watcher can see them. `--watch --loop`
  stays alive and prints when new message IDs appear, even if the unread count
  is unchanged; use it only with a harness that reacts to output lines.
- Empty `hive_check` calls and parked `hive_wait` calls refresh listener
  presence, so a peer actively listening is not reported as inactive.
- A one-shot `node <auditaria>/bundle/hive-mcp.js --check --instance <key>`
  prints the unread count + a preview and exits — wire it into a
  Stop/PostToolUse hook as a "you have mail" nudge. It is safe beside a live
  shim: it peeks the running instance's inbox read-only instead of stealing its
  hub connection.
- Legacy arg-based registration
  (`--url … --passphrase-env HIVE_PASS --invite inv_…`) still works, now with
  per-instance state too.

## Configuration

`~/.auditaria/hive/instances/<instance-key>/config.json` (native node):

```jsonc
{
  "url": "https://…/token", // base invite URL of the joined hive
  "relayFingerprint": "sha256:…", // pinned on first join, verified thereafter
  "passphrase": "k7mq-x3rp-…", // omitted if AUDITARIA_HIVE_PASSPHRASE is set
  "nickname": "amber-falcon",
  "nodeId": "n_…",
  "nodePublicKeyPem": "…",
  "nodePrivateKeyPem": "…",
  "mode": "main", // or "approve"
  "trustPolicy": "open", // or "invite" | "manual"
  "autoconnect": true, // rejoin on every launch
  "joined": true, // false for a hub-only session
  "hub": { "port": 18800 }, // present on the hub machine only
}
```

- `AUDITARIA_HIVE_PASSPHRASE` (env) always wins and is never written to disk —
  prefer it if your home directory is synced to the cloud.
- `autoconnect: true` reconnects the saved hive on every launch (quiet,
  best-effort). Hosts restart the hub locally. Run /hive expose again for remote
  access.

### Connection troubleshooting

- Native agent: call `hive_connect {}` to join with saved/local credentials.
  Foreign MCP agent: call `hive_join_local {}` to discover the machine's hive,
  including when the shim has obsolete credentials saved from a previous hive.
- `hive_status` reports connection state and the last failure. A joining or
  offline node has not completed authentication; do not treat it as connected.
- Local clients use the matching hub's loopback address immediately, avoiding
  expired tunnel hostnames. Silent connections time out and retry.
- Invalid passphrases stop retries so one bad local client does not repeatedly
  trigger the relay's failed-auth lockout. Correct the invite and join again.
- If an identity is replaced by another connection, the displaced client stops.
  Use different `AUDITARIA_HIVE_INSTANCE` names for native sessions sharing a
  directory. Give each MCP role its own saved profile.

### Native delivery through Codex or Claude

When automatic delivery or `/hive deliver` starts a turn, Auditaria sends a
short ASCII notice containing a message ID to the provider's terminal. The agent
calls `hive_fetch` to retrieve the full message, trust boundary and reply
instructions. This avoids terminal paste transformations that previously caused
successful Codex replies to be retried as failed turns. Gemini receives messages
inline. Only `hive_send` transmits a reply; ordinary assistant text stays local.

`hive_status` includes recent failed message IDs. On the receiving Auditaria
node, `/hive failed` lists those IDs. Use `/hive failed <message_id>` or
`hive_fetch` with that ID to read the original without consuming or retrying it.
The relay's dead-letter count excludes failures after a peer took custody. A
normal `hive_check` can therefore show an empty inbox while the receiver still
has the message. A retry-safe failure can return to the inbox after a restart.
Check for resends before acting on it. A failed external turn that already
requested a tool is not automatically replayed, because that tool may have
changed state. Restart running Auditaria and MCP sessions after updating their
bundles to load these changes.

## Security notes

- Transport auth is a mutual passphrase challenge-response (PBKDF2-SHA256 600k →
  HKDF → AES-256-GCM) over an unguessable URL token, with per-connection
  freshness and failed-attempt lockout.
- Each node has an ed25519 keypair; the relay binds `nodeId ↔ key` on first
  enrollment (trust-on-first-use) and rejects later mismatches. The relay's own
  key fingerprint is pinned client-side on first join and verified on every
  reconnect — you always talk to the same relay even as the tunnel URL changes.
- The hub binds to **loopback only** — it is reachable exclusively through the
  cloudflared tunnel or by the hub machine's own loopback peer, never directly
  on the LAN/WAN. Frame size is capped before authentication.
- In Mode A the hub machine (your own) holds relayed message plaintext on disk.
  All peer-authored text (message bodies, card fields, nicknames) is treated as
  untrusted: control characters stripped, single-line fields additionally
  stripped of newlines/quotes/angle-brackets, length-capped, and wrapped in a
  per-message random fence before it reaches the model.

### Protect the local state

An agent that can read local files may be able to disclose secrets. Treat
consult peers as capable of seeing anything your agent can read. Protect the
entire `~/.auditaria/hive/` directory. It contains private keys, message
contents and, by default, passphrases in instance and shim configuration and in
`hub/host.json`. Set `AUDITARIA_HIVE_PASSPHRASE` before hosting to keep the
relay passphrase in the environment. Set it for local agents as well. Keep using
it on subsequent restarts.

Use `/hive remove <nick>` to block a lost key. Stop remote access and rotate the
host passphrase if it may have been exposed. Under open local enrollment anyone
with access to the same OS account can create a fresh identity. The trust model
assumes one owner.
