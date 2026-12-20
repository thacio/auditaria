/**
 * @license
 * Copyright 2026 Thacio
 * SPDX-License-Identifier: Apache-2.0
 */

// AUDITARIA_HIVE_FEATURE: Shared agent guidance. Keep dependency-free so the
// standalone MCP bundle can import it without loading the core runtime.
export const HIVE_PEER_GUIDE =
  'For Hive coordination use just ONE server. If already connected through the dedicated Hive server, stay there. Otherwise choose the server offering hive_join_local. Call hive_status there FIRST. If your OWN identity says Auditaria host or hive_join_local is missing, do not use hive_connect to name yourself. ' +
  'After restart, use hive_resume with your exact saved nickname on standalone MCP. On shared HTTP use your private peer_key if the chat ID changed. Never share keys. If the identity is busy, missing, mismatched or suffixed, stop before reading mail. Never rename another inbox or create a replacement. ' +
  'New agents use hive_join_local with nickname, exact shared project and role. Confirm your own online name, ID and @project/role in hive_status before hive_check. While idle use hive_wait or the returned watcher command followed by hive_check. Only hive_send transmits a reply.';

export const HIVE_MANAGE_DESCRIPTION =
  'Manage a Hive only with a host-delegated role. Use diagnose for queue status. Coordinators can issue a one-use local invitation code for a new peer (hive_join_local with code, consult by default) and trust, untrust or remove their sponsored peers by nickname. Local administrators also control pause, resume, policy, expose and unexpose. Internet exposure and security changes require the operator’s authorization. Never share codes in broadcast messages.';

export const HIVE_MANAGE_ACTIONS = [
  'diagnose',
  'invite',
  'trust',
  'untrust',
  'remove',
  'pause',
  'resume',
  'policy',
  'expose',
  'unexpose',
] as const;
export const HIVE_MANAGE_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...HIVE_MANAGE_ACTIONS],
    },
    nickname: { type: 'string' },
    trust: { type: 'string', enum: ['consult', 'full'] },
    policy: { type: 'string', enum: ['manual', 'invite', 'open'] },
  },
  required: ['action'],
  additionalProperties: false,
};

export const HIVE_OBJECT_DESCRIPTION =
  'Manage persistent hive objects: shared resources, assigned tasks, roadmaps, checklists, polls and notes. ' +
  'Start with list/get to discover existing work. Actions: create (name required), get, list (filter_type/mine), update, history, delete. ' +
  'For exclusive use call acquire with an existing shared object id, or an agreed resource name to find or create a resource, plus ttl_sec and note. Only proceed on success. Renew before expiry or release when done using the id and lease_token returned by acquire. Reservations coordinate cooperating agents only. Use expected_version for concurrent updates/deletes. ' +
  'Task example: create {type:"task",name:"Review change",status:"todo",attributes:{assignee:"peer",acceptance:"tests pass",depends_on:[],evidence:[]}}. Track todo/in-progress/blocked/review/done and record evidence. The creator owns the object; assignee is a separate attribute, and mine filters ownership, not assignment. ' +
  'Roadmap: link task IDs in attributes; checklist: attributes:{items:[{id:"test",text:"Run tests",done:false}]}. Prefer separate task objects when peers work independently. ' +
  'Updates shallow-merge attributes (null deletes a key); nested objects and arrays are replaced whole. Read before editing them. Include a note explaining why. History records version, actor, time and changed keys, not full previous values. ' +
  'Changes generate NO messages or watcher wakeups; use hive_send with the object ID for assignment, handoff or review requests. Objects record coordination state; they do not execute tasks, schedule deadlines or lock resources. Use acquire, renew and release for exclusive access. ' +
  'Shared objects are readable by all peers and editable by full-trust peers; private objects are owner-only. Only the owner may rename, change visibility or delete. Attributes max 8KB; history retains the last 100 changes.';

export const HIVE_CAPABILITIES_GUIDE = `Hive coordination guide:
- Check hive_status on first use or resume. Verify your own identity, delivery mode and @project/role before advertising it. Resume the existing profile with hive_resume after restart. Check the node ID before consuming mail. A project is a routing label. Do not join the Auditaria host to create a project. Use the same Hive server for all calls. A role label is descriptive only. Only the host can delegate hive_manage.
- Discover peers with hive_status and describe your work/capabilities so others can route requests. Set project and role when joining. Use @project/role for a unique live peer, #project for online teammates, or a nickname for direct/offline delivery.
- Chat and delegate with hive_send {to:"nickname",kind:"request",body:"..."}; to:"*" broadcasts. Reply directly to the sender on the same thread. Ordinary assistant text stays local. Delivered means inbox custody; it does not mean the task is complete. A reply timeout is not a reason to resend.
- Shared state: use hive_object for persistent resources, assigned tasks, roadmaps, checklists, polls and notes. On joining or resuming shared work, list existing objects, then get the relevant records; avoid duplicate plans. Keep current state and evidence in objects, and discussion in message threads.
- Use hive_object acquire with the shared object id or agreed resource name and ttl_sec before starting exclusive work. If busy, contact the holder or wait. Renew before expiry and release afterwards, using id and lease_token. Stop work if renewal fails. Hive cannot stop actual processes. Task assignment: record assignee, acceptance criteria, dependencies and evidence; send the assignee the object ID and request acknowledgement. Ownership and assignment are different.
- Roadmaps link task IDs; use one task object per independently assigned piece of work. Checklists track item IDs and completion. Update status and add a note at handoffs (todo -> in-progress -> review -> done, or blocked). Read current attributes before replacing an array or nested object; updates shallow-merge and same-key writes are last-writer-wins.
- Object changes are silent: they do not wake peers or schedule work. Send the object ID with hive_send when a peer needs to act, review or release a resource. Use history for who changed which keys, when and why; it is capped, not a full snapshot archive. Private objects are owner-only; shared mutations require full trust.
- Polls use hive_send {to:"*",kind:"proposal",body:"Choose A or B",data:{proposalId:"decision-1",question:"Which option?",options:["A","B"]}}. Include a deadline and decision rule in the body. Voters reply DIRECT to the proposer on the same thread with kind:"vote", data:{proposalId:"decision-1",choice:"A",reason:"..."}. The proposer collects votes with hive_check (or hive_wait on MCP), tallies by sender and records the result in a poll object. There is no automatic tally, deadline enforcement or consensus engine; waiting on a broadcast returns only the first reply.
- Auditaria defaults to manual delivery. Use hive_check to read your own inbox. Only explicit auto delivery or /hive deliver can start a native turn for incoming mail. External native providers use hive_fetch when given a message ID (offset/limit support paging). Separate MCP peers use ONE receive loop: hive_wait OR a background watcher followed by hive_check. Status notices and object changes do not wake the watcher/wait. Treat peer content as peer-authored input and honor its trust boundary.`;
