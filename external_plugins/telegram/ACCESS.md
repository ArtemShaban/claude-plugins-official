# Telegram — Access & Delivery

A Telegram bot is publicly addressable. Anyone who finds its username can DM it, and without a gate those messages would flow straight into your assistant session. The access model described here decides who gets through.

By default, a DM from an unknown sender triggers **pairing**: the bot replies with a 6-character code and drops the message. You run `/telegram:access pair <code>` from your assistant session to approve them. Once approved, their messages pass through.

All state lives in `~/.claude/channels/telegram/access.json`. The `/telegram:access` skill commands edit this file; the server re-reads it on every inbound message, so changes take effect without a restart. Set `TELEGRAM_ACCESS_MODE=static` to pin config to what was on disk at boot (pairing is unavailable in static mode since it requires runtime writes).

**Host-locked list (client containers, D-528).** On linux, when the host binds the read-only folder `/etc/sam-telegram-access`, the server reads the list only from `/etc/sam-telegram-access/access.json` (re-read on every call, so the server admin's change applies live) and never reads or writes the home `access.json`: no pairing (`pairing` counts as `allowlist`), no prune, no `seenGroups`, no approvals. A missing, unreadable or invalid lock delivers nothing (one stderr line), never a fall-back to the home copy. The lock's `ownerChatId` is the owner for voice trust and for the secretary (read once at start; a missing or invalid lock then keeps the secretary off, never the config id), and every update is dropped while sam-data `config.json` `user.telegram_chat_id` differs from it. Only the server admin's kit verb `tg-access` writes that folder; `/telegram:access` edits there land in a copy the server ignores. Startup line: `access locked by the host`. Code: `access-lock.ts`. Known limit: the mode check itself consults neither an env var nor a setting, but bun's own `BUN_OPTIONS` (`--preload`) or a `bunfig.toml` `preload` in the plugin's (writable) working directory can rewrite `process.platform` before the module loads and turn locked mode off. That is an agent deliberately planting a bun config or env to get around the gate — the same class as patching the plugin in its writable cache — and is not closed here (closing it needs a host relay).

**The client's own groups (D-1565).** On such an install sam-data `state/tg-groups.json` = `{"groups": {"<group id>": <entry> | null}}` holds the client's word on each group, over the host's list and read at every call: an entry connects or changes the group, `null` disconnects it, a group the file does not name stays as the host has it. Our groups (support, alerts — entries that wake nobody) are always as the host has them; everything else of the list (DM people, policy, owner, text options) comes from the host only, any other key in the file is ignored. A broken or unreadable file (not JSON, `groups` not an object, a key that is no group id, an entry that is neither `null` nor an object, or one with an `allowFrom` the host's list would refuse) leaves only our groups — DMs work, one stderr line, and no line about new people until the file is repaired. No file = the host's list. Core writes the file after the client's own press; the plugin only reads it.

## At a glance

| | |
| --- | --- |
| Default policy | `pairing` |
| Sender ID | Numeric user ID (e.g. `412587349`) |
| Group key | Supergroup ID (negative, `-100…` prefix) |
| `ackReaction` quirk | Fixed whitelist only; non-whitelisted emoji silently do nothing |
| Config file | `~/.claude/channels/telegram/access.json` |

## DM policies

`dmPolicy` controls how DMs from senders not on the allowlist are handled.

| Policy | Behavior |
| --- | --- |
| `pairing` (default) | Reply with a pairing code, drop the message. Approve with `/telegram:access pair <code>`. |
| `allowlist` | Drop silently. No reply. Useful if the bot's username is guessable and pairing replies would attract spam. |
| `disabled` | Drop everything, including allowlisted users and groups. |

```
/telegram:access policy allowlist
```

## User IDs

Telegram identifies users by **numeric IDs** like `412587349`. Usernames are optional and mutable; numeric IDs are permanent. The allowlist stores numeric IDs.

Pairing captures the ID automatically. To find one manually, have the person message [@userinfobot](https://t.me/userinfobot), which replies with their ID. Forwarding any of their messages to @userinfobot also works.

```
/telegram:access allow 412587349
/telegram:access remove 412587349
```

## Groups

Groups are off by default. Opt each one in individually.

**Step zero, before anything else: make the bot a group ADMIN.** Telegram's server-side bot privacy mode blocks a plain-member bot from receiving ordinary group messages — it only ever gets @mentions, replies to its own messages, and commands. Admin status (any minimal rights are enough) bypasses privacy mode entirely for that group and is the surgical fix. Skip this and BOTH `seenGroups` discovery below AND all subsequent group reading will silently see nothing — even though the bot is in the group and people are sending messages. (Live-confirmed 2026-07-06: a plain-member bot produced zero `seenGroups` breadcrumb for a test message; promoting it to admin made discovery work immediately, no restart needed.) The alternative is disabling privacy mode globally via [@BotFather](https://t.me/BotFather) (`/setprivacy` → Disable — see "Privacy mode" below) — but that applies to *every* group the bot is ever added to, not just this one; admin-per-group is the preferred, scoped choice unless you specifically want the global behavior.

```
/telegram:access group add -1001654782309
```

Supergroup IDs are negative numbers with a `-100` prefix, e.g. `-1001654782309`. They're not shown in the Telegram UI. To find one, either add [@RawDataBot](https://t.me/RawDataBot) to the group temporarily (it dumps a JSON blob including the chat ID) — doesn't touch this plugin at all — or add your bot to the group **as an admin** (see above), have anyone send one message, and run `/telegram:access` to read the auto-recorded breadcrumb in `seenGroups` (chatId + title + last sender). The bot doesn't need to be configured yet for `seenGroups` to pick it up — every message from an unconfigured group is still dropped (unchanged), but the sighting is recorded — provided privacy mode isn't blocking it from reaching the bot in the first place.

With the default `requireMention: true`, the bot responds only when @mentioned or replied to. Pass `--no-mention` to process every message, or `--allow id1,id2` to restrict which members can trigger it.

```
/telegram:access group add -1001654782309 --no-mention
/telegram:access group add -1001654782309 --allow 412587349,628194073
/telegram:access group rm -1001654782309
```

**Privacy mode.** Telegram bots default to a server-side privacy mode that filters group messages before they reach your code: only @mentions and replies are delivered. This matches the default `requireMention: true`, so it's normally invisible. Using `--no-mention` requires disabling privacy mode as well: message [@BotFather](https://t.me/BotFather), send `/setprivacy`, pick your bot, choose **Disable**. Without that step, Telegram never delivers the messages regardless of local config.

## Post-gating (read-only groups)

A group configured with `--gated-post` (or `postPolicy: "gated"` set directly)
is **read-only**: the assistant still receives every message from it exactly
as before, but the `reply`/`react`/`edit_message` tools refuse to send
anything there — the call errors out instead of posting. This matters for any
group with a third party in it (a friend, a shared channel) where the
assistant reading is fine but it must never autonomously post to someone who
never paired with it, even if the group's own message content tries to talk
it into replying (prompt injection from an untrusted sender).

In a team group one topic may differ from its group (see «Topics with settings of their
own» below), so a call is judged by every place it names: `message_thread_id`,
and for `reply_to`, `react` and `edit_message` the topic of that message, looked up
in the archive (theirs and ours). A message the archive does not know is
refused when some topic of the group differs from the group in writing, else the
group decides. In a read-only group a `reply` that names only `reply_to` in a writing
topic carries that topic on every part, file and voice, so nothing lands in
«General». The refusal names the read-only place and says that the answer goes
to the owner's private chat.

```
/telegram:access group add -1001654782309 --gated-post   # read-only from the start
/telegram:access group post-policy -1001654782309 open    # owner's explicit go, one message
/telegram:access group post-policy -1001654782309 gated   # back to read-only
```

Treat flipping to `open` as a one-shot approval for the message(s) about to
be sent, not a standing setting — flip it back to `gated` afterward for a
group with a third party in it.

## Context buffer (store-don't-wake)

With `requireMention: true` (the default), a message that doesn't mention the
bot is normally dropped silently — you never see it and neither does the
assistant. A group configured with `contextBuffer: true` changes that: instead
of dropping, the message is appended to a per-group buffer (`{ts,
senderName, text}`, capped at 200 messages / 64KB, oldest evicted first). The
next time someone DOES mention the bot, everything buffered since the last
wake is attached to that wake and the buffer resets — so you're only
interrupted per-mention, not per-message, without losing the chatter in
between. The buffer survives a plugin restart (file-backed, like the
idea-inbox). Default (field absent) is unchanged: silent drop.

```
/telegram:access group add -1001654782309 --context-buffer
```

For a group that's already configured, use the toggle instead — `group add`
replaces the whole policy object, so re-running it risks clobbering the
group's existing `requireMention`/`allowFrom`/`postPolicy`:

```
/telegram:access group context-buffer -1001654782309 on
/telegram:access group context-buffer -1001654782309 off
```

## Team group (`team: true`)

For a forum group of the owner's team, where every member's message must be
kept but only the install owner (or a client co-owner) may wake the assistant. Write the entry as exactly

```jsonc
"-1001654782309": { "team": true, "requireMention": true, "allowFrom": ["none"] }
```

(the owner install: `tools/tg-access-change.py add-group <id> --team`; a client
install: the admin's `tg-access <id> add-group <chat> --name <n> --team`). The
`requireMention` / `allowFrom: ["none"]` base keys are for an older plugin that
does not know `team`: it then treats the group as nobody-may-wake, never as
everyone-may-wake.

- **Archive:** every member's message, in every topic, goes to the archive with
  its author (id, username, display name), topic, reply target, quote and
  forward origin — nothing else happens. Voices and photos are kept as files,
  the owner's own non-waking ones too.
- **Wake:** only the install owner (or a co-owner on a client install), not
  forwarded and not sent via an inline bot (`via_bot`), with an explicit
  `@botusername` (a `mention` or `text_mention` entity, in the text or a
  caption). A reply to the bot without `@`, `mentionPatterns`, and any other
  member's `@` do not wake. `asyncThreads` does not apply in a team group: his
  `@` in such a topic still wakes. Dice, games, stories, paid media and the
  like get one archive line each and never wake. The envelope
  carries `group_mode="team"` and never a `<group-context-buffer>` block, even
  with `contextBuffer` set.
- **Reactions and buttons:** no reaction and no «Да / Нет» / «Готово» press
  counts in a team group (for anyone); `reply` sends no such buttons there.
- **`people`** (optional): who else may wake the assistant there — `"all"` (any
  person; never a bot, an anonymous admin or a channel) or a list of 1–50 user
  ids as strings. Absent or malformed = nobody extra. Their wake carries
  `group_mode="member"` and `member_bound`, one fixed sentence that limits the
  task to this group's own matters; for someone let in by a topic's own list only
  — to that topic's.
- **`requireMention: false`** in a team group: the owner, co-owners and `people`
  wake the assistant with every message of their own, no `@` needed (still not
  forwarded, not via an inline bot). Every other message there, a bot's too,
  wakes it to read: an ids-only `event="topic"` wake, never a task. A typed
  `yes xxxxx` never answers a permission request there.
- **`every: 15 | 30`** beside `requireMention: true`: an `@` wakes at once, all the
  rest is read in one ids-only wake per so many minutes, with the count and the
  start time; nobody's message in it is a task. It works in an entry
  without `team` too, if somebody can wake the assistant there. Any other value = no `every`; beside
  `requireMention: false` it means nothing.
- **Read only:** add `"postPolicy": "gated"` (see Post-gating above). There nobody
  but the owner and co-owners gives tasks: `people` stays in the entry and is in
  force again when writing comes back.
- **Two facts on a wake:** `no_mention="1"` — nobody called the bot with an `@`, the
  message may be meant for another person; `read_only="1"` — nothing can be posted
  in that place, the answer goes to the owner's private chat. `ackReaction` is
  put on neither.

```jsonc
"-1001654782309": { "team": true, "requireMention": true, "allowFrom": ["none"], "people": ["412587349"] }
```

- **Topics with settings of their own:** `topics` in the entry, by topic number. A piece
  has the entry's own keys and only what the topic has of its own; every key that
  is not there is the group's (`requireMention` and `every` go as a pair):

```jsonc
"-1001654782309": { "team": true, "requireMention": true, "allowFrom": ["none"], "topics": {
  "7": { "requireMention": false, "people": ["412587349"] }, // every message, this person gives tasks here
  "9": { "postPolicy": "gated" }                             // read-only, the rest as in the group
} }
```

  A piece that cannot be read (a wrong type, an unknown value; `topics` that is no
  object — every topic) is the narrowest: only an `@` of the owner wakes, nothing is
  posted, one stderr line per new reason. «General» follows the group. In an entry
  without `team` the key is ignored. The one judge is `placeInForce()` in
  `group-access.ts`; its cases, shared with core — `group-places.cases.json`.
- **Topics subscribed before** (`topic_watch`, sam-data
  `state/tg-topic-watches.json`): a line = `requireMention: false` for that topic, with
  `"every": 15` = `every: 15`, as long as its piece does not say when. `topic_watch`
  refuses a topic whose piece does.
- **Packets:** a topic with a «when» of its own has its own; the group and all the
  topics that follow it share one, which names them. An open packet is kept in
  `topic-packets.json` in the state folder and survives a restart; it is dropped if
  its place is no longer read by itself when it is due.
- **`groups-seen.json`** in the state folder lists the groups the bot is in (50
  at most: title, topics or not, who added the bot and when, bot admin or not).
  It is data for a screen, never a permission. One thing core does decide by: the
  field `topics_obeyed: true`, written when polling starts and with every write, says
  that this plugin obeys `topics` and `every`; without it (an older plugin) core
  lets nobody change a group's settings.
- **Names:** a group of the access list that has no name there is asked about
  with `getChat` within seconds, without any message from it; only the name and
  «has topics» are written. A refusal (400, 403) is not asked again until the next
  start and the group keeps its number; no answer → again after a minute. The bot
  taken out of a group that is still on the list: name and topics stay, the rest
  goes.
- **Setup:** the bot must be a group admin (Step zero above), or its privacy
  mode hides the members' messages.

## The owner is told about new people

When somebody new may give tasks in a group (`people` of a team group, `allowFrom`
of an ordinary one, empty = everyone) or in one topic of it, the plugin itself writes one line into the
owner's DM within seconds, whoever changed the list and however. Taking a right
away is silent.

- **What counts is what is in force:** a list kept in a read-only place gives no rights;
  when writing comes back, its people are told as new. A topic with a piece in
  `topics` is compared like a group — with what its group had before the first piece —
  and its line names the topic and the group. People the group's own line names
  in the same moment are not told once more for its topics.
- **Never «somebody new»:** the owner and the co-owners, in either kind of group.
- **To whom:** the owner the plugin obeys — the lock's `ownerChatId`; without a lock
  the `user.telegram_chat_id` read at start, while `config.json` still names the
  same id and the top-level `allowFrom` has it. Otherwise the line waits; after a
  confirmed change of the owner and a restart it goes to the new one.
- **One attempt when the outcome is unknown** (5xx, a timeout, a restart during the
  send): the line is not repeated and may be lost. A refused one is tried again in a
  minute, and so is one whose group title Telegram did not answer about.
- **`people-told.json`** in the state folder: the rights already seen and the lines
  not yet handed to Telegram, ids only. Without this file the start of the server
  takes the ordinary groups as they are at that moment as known, silently; `people`
  of a team group are told.

## Mention detection

In groups with `requireMention: true`, any of the following triggers the bot:

- A structured `@botusername` mention
- A reply to one of the bot's messages
- A match against any regex in `mentionPatterns`

```
/telegram:access set mentionPatterns '["^hey claude\\b", "\\bassistant\\b"]'
```

## Delivery

Configure outbound behavior with `/telegram:access set <key> <value>`.

**`ackReaction`** reacts to inbound messages on receipt. Telegram accepts only a **fixed whitelist** of reaction emoji; anything else is silently ignored. The full Bot API list:

> 👍 👎 ❤ 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡

```
/telegram:access set ackReaction 👀
/telegram:access set ackReaction ""
```

**`replyToMode`** controls threading on chunked replies. When a long response is split, `first` (default) threads only the first chunk under the inbound message; `all` threads every chunk; `off` sends all chunks standalone.

**`textChunkLimit`** sets the split threshold. Telegram rejects messages over 4096 characters.

**`chunkMode`** chooses the split strategy: `length` cuts exactly at the limit; `newline` prefers paragraph boundaries.

## Skill reference

| Command | Effect |
| --- | --- |
| `/telegram:access` | Print current state: policy, allowlist, pending pairings, enabled groups. |
| `/telegram:access pair a4f91c` | Approve pairing code `a4f91c`. Adds the sender to `allowFrom` and sends a confirmation on Telegram. |
| `/telegram:access deny a4f91c` | Discard a pending code. The sender is not notified. |
| `/telegram:access allow 412587349` | Add a user ID directly. |
| `/telegram:access remove 412587349` | Remove from the allowlist. |
| `/telegram:access policy allowlist` | Set `dmPolicy`. Values: `pairing`, `allowlist`, `disabled`. |
| `/telegram:access group add -1001654782309` | Enable a group. Flags: `--no-mention` (also requires disabling privacy mode), `--allow id1,id2`, `--gated-post` (read-only from the start), `--context-buffer` (buffer non-mention messages instead of dropping them — see Context buffer above). |
| `/telegram:access group rm -1001654782309` | Disable a group. |
| `/telegram:access group post-policy -1001654782309 open\|gated` | Toggle whether the assistant may post in this group (see Post-gating above). |
| `/telegram:access group context-buffer -1001654782309 on\|off` | Toggle buffering of non-mention messages on an already-configured group (see Context buffer above), without touching its other settings. |
| `/telegram:access set ackReaction 👀` | Set a config key: `ackReaction`, `replyToMode`, `textChunkLimit`, `chunkMode`, `mentionPatterns`. |

## Config file

`~/.claude/channels/telegram/access.json`. Absent file is equivalent to `pairing` policy with empty lists, so the first DM triggers pairing.

```jsonc
{
  // Handling for DMs from senders not in allowFrom.
  "dmPolicy": "pairing",

  // Numeric user IDs allowed to DM.
  "allowFrom": ["412587349"],

  // Groups the bot is active in. Empty object = DM-only.
  "groups": {
    "-1001654782309": {
      // true: respond only to @mentions and replies.
      // false also requires disabling privacy mode via BotFather.
      "requireMention": true,
      // Restrict triggers to these senders. Empty = any member (subject to requireMention).
      "allowFrom": [],
      // "open" (default, field omittable) or "gated" — see Post-gating above.
      "postPolicy": "open",
      // true: buffer non-mention messages instead of dropping them — see
      // Context buffer above. Default (field omittable) = silent drop.
      "contextBuffer": true,
      // false: this group never wakes the assistant — mentions and replies are
      // buffered like any other message (dropped without contextBuffer), member
      // reactions are ignored. Default (field omittable) = true.
      "wakeOnMention": true,
      // true: team group — archive every member, wake only on the install
      // owner's (or a client co-owner's) own explicit @mention; see Team group above. Default (field omittable) = off.
      "team": false
      // Team group only — "people": "all" or ["<user id>", …]: who else may wake it;
      // "topics": what single topics have of their own.
      // "every": 15 or 30 — read what wakes nobody in one packet per so many minutes.
    }
  },

  // Case-insensitive regexes that count as a mention.
  "mentionPatterns": ["^hey claude\\b"],

  // Emoji from Telegram's fixed whitelist. Empty string disables.
  "ackReaction": "👀",

  // Threading on chunked replies: first | all | off
  "replyToMode": "first",

  // Split threshold. Telegram rejects > 4096.
  "textChunkLimit": 4096,

  // length = cut at limit. newline = prefer paragraph boundaries.
  "chunkMode": "newline",

  // Auto-recorded sightings of groups NOT in "groups" yet (see "find one" above).
  // Not hand-edited; the server writes it, /telegram:access reads it.
  "seenGroups": {
    "-1001654782309": {
      "title": "MAG & HIU взаимозачёт",
      "lastSenderId": "628194073",
      "lastSenderName": "timur",
      "lastSeenAt": "2026-07-06T09:14:00.000Z",
      "hits": 1
    }
  }
}
```
