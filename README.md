# Muse Agent

**A Windows AI agent that learns how you like answers from the chats already on your computer.**

On first run, Muse reads your Claude Code, Codex, Cline, Cursor, Gemini CLI, Copilot Chat and ChatGPT history on this machine, measures the answers you accepted, and turns the difference into style rules. If the answers you kept were short, direct and free of polite openers, your first conversation already gets answers like that. The analysis runs locally and the guide stores metrics and rules, never your messages.

It also works on your folders, runs commands behind an approval gate, builds live dashboards, writes cited research, and remembers what it learns between sessions. Memory comes with a built-in embedding model, so it costs nothing and needs no key. For chat you bring your own model: any OpenAI-compatible endpoint, including one running on your own machine.

[![Latest release](https://img.shields.io/github/v/release/CM71103/Muse-Agent?color=eaa064&label=release)](https://github.com/CM71103/Muse-Agent/releases/latest)
[![Windows](https://img.shields.io/badge/desktop-Windows-eaa064)](https://github.com/CM71103/Muse-Agent/releases)
[![MIT](https://img.shields.io/badge/license-MIT-889977)](LICENSE)

![Muse Agent workspace: a menu bar across the top, conversations and projects on the left, a turn with its steps in the middle, and the agent inspector on the right](docs/images/muse-workspace.png)

![Muse Agent in six screens: the welcome screen, a turn with its steps, the approval gate, the menu bar, the Shiva appearance, and a live dashboard](docs/images/demo.gif)

> **What leaves your machine:** the model requests you trigger, and nothing else. A remote provider receives the conversation plus whatever files, tool results and recalled memories the turn needed. Point Muse at a local model server and inference stays on the device too.

---

## Start in three steps

### 1. Get the app

Windows, from [GitHub Releases](https://github.com/CM71103/Muse-Agent/releases/latest):

| Asset | What it is |
| --- | --- |
| `MuseAgent-<version>-portable.exe` | No install. Run it. |
| `Muse-Agent-Setup-<version>.exe` | Installer (NSIS). It also carries the auto-update payload. |

Keep the whole archive together if a release ships a ZIP, and run `Muse Agent.exe` inside it.

**"Windows protected your PC"?** The exe is not code-signed yet, so SmartScreen warns about any new download. Select **More info**, then **Run anyway**. Each release lists the SHA-512 of the installer in `latest.yml` if you want to check the file first.

The installer checks GitHub for new releases and shows an **Update** button when one is out. It downloads only the changed parts and installs in place.

From source, you need **Node.js 24 or newer**, **Bun** and **Git**:

```powershell
git clone https://github.com/CM71103/Muse-Agent.git
cd Muse-Agent
bun install
bun run start
```

`bun run start` builds the local renderer bundles and opens Electron.

### 2. Point it at a model

Muse has no account of its own and ships no key. You bring a provider key: OpenAI, OpenRouter, Together, Groq, a local server, anything that speaks the OpenAI chat API. The app stores the key in the OS vault.

**No key at all?** If Ollama, LM Studio or a llama.cpp server is running on your computer, the **Get set up** card on the start screen finds it and lists its chat models. Pick one and press **Use this model**: nothing leaves your computer and nothing costs money. The same card walks you through **Learn my style** and choosing a folder, then disappears.

**Free online models.** With no local server running, the same card offers free tiers from Google Gemini, Groq, OpenRouter (its free models), Cerebras, Mistral and NVIDIA; **Settings → Connection** shows them as **Start free with** buttons. Pick one, press **Get a free key** to sign up on its site, and paste the key in Settings. Muse lists that service's models, keeps the ones that can chat (on OpenRouter only the free ones) and picks one to start with. The key is yours and is only sent to the service it was saved for. Free tiers have daily limits and may use prompts to train models, so keep private work on a local model.

**Claude.** Muse also talks to Claude directly, through Anthropic's own SDK rather than the OpenAI-style API. In **Settings → Connection** press **Use Claude**: it fills in `https://api.anthropic.com/v1` and Claude Opus 5.5. Sign in once with `ant auth login` in a terminal (Anthropic's CLI; it opens a browser tab for your Claude Console account and stores no key in Muse), or paste a Claude API key instead. A key saved for another provider is never sent to Anthropic. With Claude connected, a **Claude** card in the same tab sets:

- **How hard Claude thinks**, from Low to Max (default High). Claude decides per step how much to think; this sets how far it goes.
- **Web search and reading**, run on Anthropic's side, with the sources listed under the answer. It replaces Muse's own web tools while it is on.
- **Summaries of long sessions**, so a long run keeps going past the context limit. Claude models have a 1M-token window.
- **Retry on another Claude model** when Claude declines a request.
- **Background learning as a batch**, at half the price; results can take minutes.
- **A token budget for `/goal`**: Claude paces a whole goal run to fit it (0 for none, otherwise at least 20,000).

Other things happen on their own with Claude: the conversation is cached between steps, so each step of a long run costs less; Claude reads attached PDFs itself, pages and figures included, instead of only their extracted text; independent tool calls run together; and near the context limit Muse asks Claude for the exact token count instead of estimating.

**Settings → Connection**: base URL, API key, model. Press **Fetch models**, pick the ones you want in the chat picker, tick **In chat**, then **Save connection**.

![Searchable model library, with a separate checkbox for each model's chat visibility](docs/images/model-library.png)

A model id can also be typed by hand. Fetching the list only proves the endpoint lists it; it does not promise the model can call tools.

**One key is enough.** Memory needs no key at all: Muse ships a small embedding model (BGE-small, about 34 MB) that runs on your computer. For notes and questions in other languages, **Settings → Connection → Memory embeddings → Memory language** offers a multilingual model (about 118 MB, downloaded once and checked against a fixed checksum) that also matches a question in one language to a note in another. Fill in the memory embedding fields only when you want a hosted embedding model instead.

| Key | When you need it | Where it is kept |
| --- | --- | --- |
| Chat key | Always, unless your endpoint needs none | OS vault (DPAPI on Windows, Keychain on macOS) |
| Embedding key | Only when you replace the built-in model with a hosted one | OS vault, same place |

Neither key is written to `config.toml`, sent to the renderer, or put in a transcript. The app tells you only *whether* a key is saved, and shows a masked placeholder where you typed one.

For a terminal run, export the key for that session instead:

```powershell
$env:MUSE_LLM_API_KEY = "your-api-key"
bun run start
```

### 3. Give it a folder and a task

Select **New project**, name it, attach the folder you want it to work in. Then ask something concrete:

```text
Read the README and explain how this project is organized.
```

```text
Review the changes in this folder and identify likely bugs.
```

```text
Make a plan for adding search to this application before editing files.
```

---

## What it does

| Area | In practice |
| --- | --- |
| **Projects** | Group conversations, attach a working folder, give each project its own instructions. |
| **Files** | Explore directories, read source, write changes through the agent's tools. |
| **Commands** | Run shell commands and inspect the output, the status and the duration. |
| **Your data** | Register SQLite databases as read-only sources; the agent explores schemas and runs capped single SELECTs. |
| **Dashboards** | Ask in plain English. One SQL query per chart, re-run every time the dashboard opens. Bar, line, area, pie, stat, table. |
| **Visual pages** | Ask an explanatory question and Muse renders the answer as one self-contained interactive page. It appears live in the chat, never as a file to hunt for. |
| **Your voice** | On first run Muse reads the AI conversations already on your machine and learns the shape of the answers you accept. Style metrics only, never the content. |
| **Research** | Search Semantic Scholar, OpenAlex and arXiv, read the papers that matter, and record every source against the claim it supports. |
| **Full briefs** | `/research <topic>` runs plan, search, read, draft, review, revise, and leaves a cited brief plus its citation map on disk. |
| **Self review** | A reviewer pass scores long output against explicit axes and returns ranked fixes. The agent applies them and stops when the score stops climbing. |
| **Models** | Search what your endpoint serves, choose which models are visible in chat, switch from the composer. |
| **Subagents** | Delegate a self-contained task and follow it in its own card, with its own status and result. |
| **Memory** | Project-scoped SQLite memory with embeddings, evidence versions, quarantine and grading. |
| **MCP** | One-click presets (Filesystem, GitHub, PostgreSQL, SQLite, Browser, Memory), an import from Claude Desktop's config, or any stdio server by hand. |
| **Runs** | Tools run in parallel when they do not conflict. Every run keeps a receipt: the files it touched, the tokens, the duration and the approval record. |
| **Control** | Permission modes, approval requests, a real Stop button, and a queue you can reorder or cancel. |
| **Undo** | Every run snapshots the files it touches. One action restores them, skipping anything you edited afterwards. |
| **Attachments** | Drop a PDF or an image. Text is extracted locally, and pixels are sent only when the model can see them. |
| **Grading** | Mark an answer liked or disliked. The marker becomes a style rule, applied to the very next answer. |
| **Appearance** | Six looks, each with its own picture: Light, Dark, Krishna, Windows 7, Retro, Shiva. |

---

## The interface

![The empty workspace: the Muse mark, a greeting, three starting points, and the composer resting at the bottom](docs/images/muse-welcome.png)

A menu bar runs across the top: **Workspace**, **View**, **Window**. Every command in the app is one click from there, and the View menu is where the appearance is chosen.

![The View menu open, listing the six appearances with the current one ticked](docs/images/muse-menu.png)

A turn reads in the order it happened:

1. **Your request**, as a block with a rule down its left edge.
2. **The tools of that turn**, collected under one *Worked for N steps* disclosure. A finished step folds to a single line, a running one stays open, and a step you opened stays open.
3. **The answer**, as plain text under a small MUSE label.
4. **A files-changed card**, when the turn wrote anything, with the file names and one Undo action.

The composer is one container: the request on top, the controls underneath (the model, attach, Stop, Send), and the folder bar under it. Stop really stops: the running tool, the provider call and the queued messages all respect the cancel.

### Simple view and advanced tools

Muse opens in a simple view: chat, a folder and a model. Each thing lives in one place. The tabs at the top move between Chat, Projects, Activity and Memory. You pick the model in the chat box and the folder in the bar under it. The empty screen offers four example tasks to start from, and the activity list names each step in words, such as "Read config.ts" or "Ran npm test".

**Show advanced tools** in the sidebar brings back Boards, Pages, the Cloud PC (Box), Sandbox and Windows desktop controls, the Learning and Design studios and the status strip. The choice is kept in your profile.

When the model or the connection fails, the note says what happened in one sentence and carries the button that fixes it: **Try again**, **Choose another model**, **Open model settings** or **New session**.

The rail on the right is an inspector. It shows the status, the model, the safety mode, the memory layer, and the live activity of the session.

### Six appearances, each with a picture

![The Shiva appearance: a trident drawn behind the workspace in ash and saffron](docs/images/muse-appearances.png)

| Appearance | What it is |
| --- | --- |
| **Light** | The daylight palette, its own tokens, not an inverted dark theme. |
| **Dark** | The neutral workbench: hairline chrome, one accent, 13px type. |
| **Krishna** | Deep indigo and teal with gold. |
| **Windows 7** | The Aero light rays and glossy blue chrome. |
| **Retro** | An amber phosphor terminal: monospace, scanlines, a warm bloom. |
| **Shiva** | Ash, saffron and a trident on deep blue-black. |

The pictures are inline SVG, so the app stays offline and carries no image files. Pick one from **View → Appearance** or from the swatches in Settings; it persists across launches.

### Your own wallpaper

Settings → Workspace → **Wallpaper** puts a picture of your own behind the three panels, in any appearance. Choose a PNG, JPG or WebP file up to 20 MB; Muse checks that the file really is the picture its name says, then copies it into `wallpaper\` in the configuration directory, so moving or deleting the original changes nothing.

Text stays readable over any picture. Muse samples the picture and fills each panel with the appearance's own colour, just opaque enough that every text colour keeps a 4.5:1 contrast over the busiest part of it. **How much of the picture shows** can make it fainter than that, never stronger. A plain or dark picture shows through more; a bright, busy one shows mainly between the panels. The limit is worked out again when you switch appearance. **Remove picture** brings back the appearance's own background.

The moving background glow is now off by default; turn it on under the same heading if you like it.

---

## Control

Change the mode from the sidebar. Every registered tool call passes through the Sentinel policy gate.

| Mode | File access | Commands and other actions |
| --- | --- | --- |
| **Ask** | Reads inside the granted project scope are automatic, anything else asks. | Side-effect tools need approval. |
| **Accept edits** | Project reads and in-project writes are automatic. | Shell and web actions still ask. |
| **Plan** | Read tools still respect the file scope. | Writes, shell commands and web actions are blocked. |
| **Auto** | Registered file tools can run anywhere, including outside the selected folder. | Tools, shell, MCP and delegation run without prompts. |

Deny rules apply in every mode, and unknown tools are rejected.

A command approval describes well-known commands in a sentence ("Runs the project's tests. It does not change your files."). Next to **Allow once**, **Allow for this session** lets that exact command run again without asking until you start a new session. It is not offered for high-risk commands (deletion, system changes, pipe-to-shell) or for subagent requests, and deny rules and Plan mode still block it.

![A permission request showing the exact command, the full request details, and a one-time Allow or Deny choice](docs/images/muse-approval.png)

**Commands run with your Windows user permissions.** The approval gate is a policy check, not an operating-system sandbox. Read the command before you allow it.

Subagents share the parent's live permission policy while keeping their own model context, and a child agent cannot spawn further children.

### Undo

Every run that changes files can be undone: from the card under the answer, or later from the run's row in **Activity → Runs**. In a git project this includes files changed by shell commands; outside git, and for files git ignores, only Muse's own file edits are covered. Undo never overwrites later work: a file changed again after the run is left as it is and reported.

### Long tasks and goal mode

A few checks keep long runs on track. A call that failed twice with the same arguments is not sent a third time. A reply that explains an error instead of fixing it is sent back once to try the fix. A new notes or summary file that you did not ask for is refused (the explanation belongs in the answer). Three steps before the step limit, Muse is asked to finish at a clean point and say what is left.

`/goal <what you want>` keeps Muse working until the result is shown to be met. Muse first writes two to six "done when" criteria, then works in rounds. After each round the app runs the check commands itself, through the same approval gate as any command, and a separate model call judges the criteria no command can prove, from the evidence only. Muse saying "done" does not count. Add `--check "npm test"` to name the proof yourself, and `--rounds 8` to allow more rounds (default 5, up to 12). It stops when every criterion is met, when the rounds run out, when two rounds in a row change nothing, or when you press Stop, and ends with a list of each criterion and how it was checked. Goal mode needs a project folder.

---

## What Muse remembers

### Memory

Memory lives in SQLite next to the app, scoped per project. It stores scoped records with their metadata, retrieves them by embedding within a per-turn budget, captures durable preferences as they come up, and extracts useful facts at the end of a session. Records carry evidence versions, ranking controls, and quarantine for content a provider rejects.

The **Memory** panel shows what Muse used for your last answer and why: a preference you stated, or how closely a note matched your question and how helpful it has been in graded answers. Search, edit or delete any memory there. An edit replaces the old record and keeps it in the audit trail.

Use `/good` or `/bad` to grade a memory-backed answer. Retrieved memories arrive as labelled context data, never as higher-priority instructions.

Embeddings come from the built-in BGE-small model, which runs on your computer, costs nothing and needs no key. Ranking, budget and topic clustering adapt to your grading and are always on. Set an endpoint, model and key in **Settings → Connection → Memory embeddings** to use a hosted model instead, and clear those fields to go back to the built-in one. Muse re-indexes existing memories when the model changes. A saved key shows as **Key saved** behind a masked placeholder, never handed back to the renderer.

### About you

**Settings → You** holds what Muse should know about you and how you want answers, plus an **Answer detail** choice (Brief, Balanced, Detailed). It applies in every chat, with or without a folder, and outranks the learned answer style. Say "remember that …" in any chat (or `/remember …`) to add a fact, and "forget …" to remove one; the tab lists each item with a Delete button. Muse never adds to it on its own. It is kept in `personal.json` in your profile, on this computer, and reaches the model only inside a chat's instructions.

Some facts hold one value at a time: your name, age, city, job, or anything said as "my … is …". A new value replaces the old one, so "remember that I'm 26" replaces "I'm 25" instead of keeping both.

### Lessons from mistakes

When a command fails and a different one works in the same run, or you reply "that's wrong" or "it still doesn't work", Muse saves a lesson for that project folder. The next time a similar task starts in the same folder, the lesson goes into that turn's instructions so the mistake is not repeated. **Settings → You** lists every lesson with its folder and a Delete button. Lessons are kept in `lessons.json` in your profile and are only used in the folder they came from.

### Your answer style

On first run Muse looks for AI conversations that already exist on your machine: a ChatGPT data export (`conversations.json`), ChatGPT caches, Claude Code transcripts (`~/.claude/projects`), Codex rollouts (`~/.codex/sessions`), Cline transcripts (`~/.cline/data/sessions`), Gemini CLI chats (`~/.gemini/tmp`), Copilot Chat sessions in VS Code, Cursor's chat history (read-only) and Muse's own sessions. It measures the answers you **accepted** against your average answer, and writes the difference into `~/.muse-agent/voice.md` as explicit rules.

You can also hand it a ChatGPT export directly: drop the original `ChatGPT.zip`, an extracted export folder, or a single exported chat anywhere into Downloads, Documents or Desktop (two levels deep is fine), then press **Learn my style**. A source counts once it holds at least five messages.

The scan runs in a worker thread, so the window never freezes, and the rail shows what is known (for example `5,767 messages · 21 liked`). Where the liked answers disagree with your average, the liked answers win.

**Learn my style** in the sidebar (also in the command palette) re-reads every local chat, finds the accepted answers and rewrites the guide. **Your rules**, under the button, lists every rule and where it came from. Remove one you disagree with and it stays removed the next time Muse learns your style; **Bring back** restores them. The analysis is local and the guide stores style metrics and rules only: never quotes, topics or conversation content.

### Skills

Type **/** at the start of the chat box to see every skill and command. Keep typing to filter, use the arrow keys, and press Enter or Tab to pick one. Send `/<skill-name>` to turn that skill on for the rest of the session, or put the task straight after it: `/pre-mortem our move to the new billing provider`. `/skill off` turns skills off again. A session you reopen keeps its skills; a new session starts without any.

A skill is a folder with a `SKILL.md` inside, the same layout Claude Code uses. Muse finds skills in:

- the open project: `.claude/skills/` and `skills/`
- your own folder, `~/.muse-agent/skills/` (**Add your own skills** in the / menu opens it)
- your Claude Code skills in `~/.claude/skills/`
- skills you added in Cindy (`~/.claude-cindy-*/skills/`)
- the skills built into the app
- the skills of every Claude Code plugin you have enabled. There can be hundreds, so they join the / list once you start typing a name.

When two skills share a name, the first place in that list wins. Muse reads them where they are, so a skill you add or update in Claude Code or Cindy shows up within a minute. Cindy's own system skills and the skills synced from a Claude account are left out, because they drive tools only those apps have. Muse loads a skill's `SKILL.md` and the Markdown files beside it, never its scripts. Skills that need a program only Claude Code has (a CLI, a server) still show up, but that part will not run here.

Built in: `five-whys`, `pre-mortem`, `systematic-debugging`, `frontend-design`, `internal-comms`, plus the Design Studio's `design-review` and `accessibility-audit`. They come from [Claude Code Templates](https://aitmpl.com), [obra/superpowers](https://github.com/obra/superpowers) and [anthropics/skills](https://github.com/anthropics/skills) under MIT and Apache 2.0; `app/skills/NOTICE.md` lists each source and licence.

### Answer feedback

Grading an answer with 👍 or 👎 (or `/good` and `/bad`) writes an explicit marker to `~/.muse-agent/feedback.jsonl`: liked or disliked, plus the objective traits of that answer. Three liked short answers and two disliked hedged ones produce *keep answers tight* and *answer directly*. The rules join the style guide in the live session, so the next answer already matches.

The policy is deliberately slow: a rule needs at least two liked samples and a margin of two over the disliked ones, so one bad day cannot flip your agent's voice.

### A review before "done"

Long answers go through a reviewer first. The `critique` tool scores a draft on correctness, completeness, clarity, conciseness and tone fit (the last one checked against your learned style), and returns ranked weaknesses with concrete fixes. The agent applies them and critiques again only if the score is still low.

Every review is archived under `~/.muse-agent/reviews/<artifact>/`: `review_v1.json`, `review_v2.json`, and a `history.json` with the score of each round. That history is how the agent knows when to stop instead of churning the draft.

Point the reviewer at a different model if you want a stronger judge:

```toml
[llm]
model = "deepseek-chat"
review_model = "gpt-5"      # optional, empty means the same model as the writer
```

---

## What Muse produces

### Live dashboards over your own data

![A live dashboard with bar, area and pie charts rendered locally](docs/images/muse-dashboards.png)

Register a SQLite database from the command palette (**Add SQLite data source**). Connections are read-only **at the driver level**: the agent physically cannot write, alter or run multi-statement SQL against them. Exploration queries are capped at 200 rows, dashboard queries at 10,000.

| Tool | What it does |
| --- | --- |
| `list_data_sources` | Lists registered connections with the ids the other tools take. |
| `sqlite_tables` | Schema exploration: tables, views and columns before any SQL. |
| `sqlite_run_sql` | One read-only SELECT, returned as `{columns, rows, truncated}`. |

Ask in plain English: *make a dashboard of orders by region with a bar chart and a pie chart*. Each chart is one SQL query stored **as a query, not as data**, so opening the dashboard re-runs every chart and the numbers are current. Six chart types render locally as SVG, with no chart library. A failed query becomes an error card on that chart and never breaks the dashboard.

### Visual pages

For anything a reader should grasp at a glance (a mechanism, a comparison, an attack path, a data table), Muse renders one self-contained HTML page **inside the chat**: steppers you can play or scrub, pick widgets you can answer, and an in-app full viewer behind **open**. Nothing redirects to a browser, and every page stays browsable in the **Pages** view across sessions.

The page is checked in a real browser before it is kept: text overlap, unreadable labels, sideways scrolling, and diagram shapes that lost the style contract are caught by name, and a page with unfilled shapes is not written at all. The source sits beside the project files so it can be revised and re-rendered.

### Research briefs

![A research brief being written, stage by stage, with the sources recorded](docs/images/muse-research-brief.png)

```
/research long context versus retrieval for coding agents
```

The pipeline runs in public:

```
plan      the topic becomes 3-5 real search queries and a section outline
search    the scholarly indexes are queried, deduped and ranked
read      the papers that matter are read and each one gets notes
draft     the brief is written, citing [1] [2] markers
critique  a reviewer scores it (llm.review_model gets a different model)
revise    the fixes are applied, then it stops when the score stops climbing
```

Every stage streams into the transcript, and the run lands on disk:

```
~/.muse-agent/briefs/<topic>-<stamp>/brief.md        the brief, with a References section
                                        /sources.json   the citation map (source to claim)
                                        /notes.json     per-paper notes
                                        /outline.json   queries and section plan
                                        /run.json       stage receipts, resumable
```

The same pipeline runs from a terminal for scripting:

```powershell
node scripts/research-brief.mts "your topic" --goal "what should we adopt" --print
```

The CLI needs `MUSE_LLM_API_KEY` exported (a terminal cannot read the app's encrypted vault) and picks up `SEMANTIC_SCHOLAR_API_KEY` the same way.

### Research that cites its sources

Training data has a cut-off, so the model can be wrong about what the state of the art *is*. Three tools make it check instead of guess:

| Tool | What it returns |
| --- | --- |
| `search_papers` | A ranked list from OpenAlex, Semantic Scholar and arXiv: title, authors, year, venue, citation count, a one-line takeaway, an id. |
| `read_paper` | The full record for the hits that matter: abstract, DOI or arXiv id, link. |
| `cite_source` | The source recorded against the artifact you are writing: id, title, year, url, the exact claim it supports and a short quote. |

The citation map lives at `~/.muse-agent/research/artifacts/<name>/sources.json`. It says what the answer is based on, and it survives the session.

**No key is required.** OpenAlex leads the search, Semantic Scholar is consulted too, and arXiv adds preprints. Responses are cached for a day, so repeated searches cost nothing. A key makes it reliable when the shared pools are rate limited: paste it in **Settings → Workspace → Research & citations** and the main process writes it into the OS credential store, exactly like the chat key. It never sits in `config.toml`, never in the renderer, never in the transcript.

```toml
[research]
max_results = 6            # 1..10
cache_ttl_hours = 24
openalex_mailto = ""       # optional, for the polite pool
```

Failures are honest: results carry their year, so stale sources are visible; a missing abstract is reported as missing; an upstream error comes back as `{ok:false, code}` with `RATE_LIMITED`, `BLOCKED`, `NETWORK` or `EMPTY` rather than as a fake empty result.

### The Design Studio

![The Design Studio: a project on the left, an artboard in the middle with the agent chat beside it](docs/images/muse-design-studio.png)

**Design** in the sidebar opens a workspace for building things properly: a project folder, the design knowledge that shapes it, a live canvas, and the same conversation you use in chat.

Four registries feed it, scanned in the same order everywhere:

| Registry | Entry document | Supplies |
| --- | --- | --- |
| `design-systems/<id>/` | `DESIGN.md` | Tokens, type, spacing, behaviour, accessibility rules. |
| `design-templates/<id>/` | `TEMPLATE.md` plus starter files | A scaffolded starting point: landing page, deck, dashboard. |
| `skills/<id>/` | `SKILL.md` | A reusable procedure, such as a design review or an accessibility audit. |
| `craft/*.md` | the file itself | Brand-agnostic quality bars, on unless you pick a set. |

Roots are scanned **project → personal → bundled**, and the first hit wins, so a project overrides your personal copy and your personal copy overrides the shipped defaults. The personal root is `%MUSE_HOME%\design\` (or `~/.muse-agent\design\` by default). Bundled defaults: two design systems, three templates, eight skills (six of them the antislop rulebooks), two craft sets.

The three bundled templates ship guidelines, and the guidelines travel with the template:

| Template | What its guidelines pin down |
| --- | --- |
| `landing-page` | No invented customer counts or testimonials, 16px minimum type, 4.5:1 contrast, one CTA per section, mobile-first at 360px. |
| `deck` | One claim per slide, six lines of body text at most, five table rows at most, every number traceable. |
| `dashboard` | Units and period on every metric, missing data is `-` and not `0`, three distinct loading, empty and error states. |

Useful when a template is scaffolded:

```text
design_status                 the active project, selections, registry roots
design_registry              list or read registry entries
design_configure              set design system, skill, template, craft, name, kind
design_scaffold               copy a template's starter files into the project
design_artifact              validate and publish .od/artifact.json for the canvas
```

A project is an ordinary folder. Selecting one writes `.od/project.json` next to your files, so the folder stays usable on its own.

### The rulebook that ships with it

Six antislop rulebooks travel inside the app: the core filter, UI and visual, copy and text, people and accessibility (WCAG 2.2), layout and mobile, and code comments. Forty rules in three tiers, a purpose test for every visual decision, and a liveliness bar.

They are usable in three ways: as a skill in the Design Studio, as `/antislop` in chat for the current session, and as the house direction in `DESIGN.md` at the root of this repository. The rules are a filter, never a substitute for a project of its own.

```text
/antislop core       the forty rules
/antislop ui         the visual layer
/antislop all        every rulebook at once
/antislop off        leave the session as it was
```

---

## Where your data lives

| Item | Where |
| --- | --- |
| User configuration | `%MUSE_HOME%\config.toml` (by default `~\.muse-agent\config.toml`) |
| Credential vault | `credentials.enc` in the configuration directory |
| Sessions | `sessions\` in the configuration directory, one JSONL file each |
| Memory database | `memory\` in the configuration directory |
| Answer feedback | `feedback.jsonl` in the configuration directory |
| Answer-style guide | `voice.md` in the configuration directory |
| Research cache and artifacts | `research\cache\` and `research\artifacts\` |
| Review history | `reviews\<artifact>\` |
| Attachments | `attachments\` in the configuration directory |
| Wallpaper | `wallpaper\` and `appearance.json` in the configuration directory |
| Alternate root | `MUSE_HOME` environment variable |
| Explicit config file | `MUSE_CONFIG` environment variable |

Keys saved through Settings use Electron's OS-backed encryption (DPAPI on Windows, Keychain on macOS). Older plaintext settings are migrated when the app loads. Environment variables still work for supplying a chat key.

The packaged app seeds its configuration from the bundled template on first run. Keep personal configuration out of git: [config.example.toml](config.example.toml) is the shareable reference, not a place for real keys.

**What is never written to web storage:** the renderer never touches it. Everything persists in files the app owns.

---

## Extending it

### MCP servers

**Settings → Integrations** adds a stdio server with its command, arguments and environment. One-click presets fill the form for the common servers (Filesystem, GitHub, PostgreSQL, SQLite, Browser, Memory), and **Import from Claude Desktop** reads your existing `claude_desktop_config.json`. Its tools appear as `mcp__<server>__<tool>` and follow the active permission mode. External servers run their own code: use the ones you trust.

### Command-line agent

The same harness without the window:

```powershell
bun run agent "Summarize this directory"
```

The terminal harness cannot read the desktop vault, so it takes credentials from the environment.

### Local host bridge

When enabled, the bridge exposes `/send`, `/status`, `/sessions`, `/cancel` and `/reset` on `127.0.0.1`. Requests need the bearer token stored as `bridge_token` in the configuration directory. It drives the running app. See the `[bridge]` section of [config.example.toml](config.example.toml).

### Box cloud desktop

**Settings → Integrations → Box by Simular → Connect Box** signs you in through the browser; no API key is pasted into chat. The **Box** button beside the model picker opens a panel with the connection state, recent tool activity and the latest returned screenshot. Box runs a cloud Linux desktop, separate from your Windows machine. After a private-file read, the egress policy can block remote Box calls unless `mcp.box.simular.ai` is in `sentinel.egress_allowlist`. Screenshot bytes go to the next model request and are not kept in session history or memory.

### Ubuntu sandbox

The **Sandbox** button beside the model picker opens an Ubuntu desktop inside Muse, with Oracle VirtualBox installed. Pick an ISO, **Create VM**, **Start**: the guest screen appears in the panel and takes mouse and keyboard input (printable ASCII, F6 returns focus to Muse). The VM gets 3 GB of RAM, two CPUs and a dynamically allocated 24 GB disk, with NAT networking. Shared folders, clipboard and drag-and-drop are not enabled, and your WSL distributions are separate. **Save clean desktop** stores a snapshot, **Reset to clean** restores it, **Stop & save** keeps the running state.

While the sandbox is the selected target, the agent receives only guest screen and input tools: host shell, file, Windows desktop, MCP and subagent tools are unavailable until you switch back with **Use host tools**.

---

## Build from source

```powershell
bun install
bun run start              # run it
bun run test               # the test suite
```

### Windows executables

```powershell
bun run dist:portable      # portable executable
bun run dist:dir           # unpacked application folder
bun run dist               # installer and portable
```

Output lands in:

```text
%LOCALAPPDATA%\MuseAgent\releases\<version>\
```

For 0.1.8 that folder holds:

| File | Purpose |
| --- | --- |
| `Muse-Agent-Setup-0.1.8.exe` | NSIS installer (auto-update payload) |
| `Muse-Agent-Setup-0.1.8.exe.blockmap` | Differential-download block map |
| `MuseAgent-0.1.8-portable.exe` | Portable executable |
| `latest.yml` | Update manifest, generated from the installer beside it |
| `win-unpacked/` | Unpacked application folder |

The output directory is not a preference. An executable built inside a Windows Low-integrity-labelled directory inherits restricted write access and fails when it needs the Temp folder, so the build wrapper stages releases in the per-user directory without changing the project's security labels.

Artifact names carry no spaces on purpose: `latest.yml` refers to the installer by URL, and a spaced filename is a classic source of updater failures. Rename an artifact by hand and you must regenerate `latest.yml`.

### Check before you publish

```powershell
bun run test                      # the suite
bun run release:check             # tests, native SQLite, package contents, ASAR integrity
bun scripts/verify-portable.mts   # launches the real portable executable under a probe
bun scripts/verify-settings.mts   # UI checks, writes screenshots into dist
bun scripts/verify-chat.mts
bun scripts/verify-design.mts
```

`release:check` builds into `dist/release-check` and writes a receipt only after the checks pass. The receipt records source hashes, Git state and package hashes. The visual scripts use an isolated preview bridge, so they never touch your real configuration or credentials.

### Publish a release

```powershell
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$release = Join-Path $env:LOCALAPPDATA "MuseAgent\releases\$version"

gh release create "v$version" `
    (Join-Path $release "Muse-Agent-Setup-$version.exe") `
    (Join-Path $release "Muse-Agent-Setup-$version.exe.blockmap") `
    (Join-Path $release "latest.yml") `
    (Join-Path $release "MuseAgent-$version-portable.exe") `
    --repo CM71103/Muse-Agent `
    --target main `
    --title "Muse Agent v$version" `
    --generate-notes `
    --latest
```

Everything after the tag in `gh release create` is an asset path, which is why the title is passed with `--title`: a title in that position would be read as a file name.

The update check is notify-only by design. Muse asks the GitHub Releases API whether a newer tag exists, shows the notes and opens the release page in your browser when you click. Nothing is downloaded or replaced in place, because the portable executable is often file-locked by Windows.

Use a new version and a new tag for every release.

### Electron fuses

`build.electronFuses` in `package.json` hardens every packaged executable:

| Fuse | State | Why |
| --- | --- | --- |
| `enableNodeCliInspectArguments` | off | Blocks `--inspect` and `SIGUSR1` debugging of the main process. |
| `enableNodeOptionsEnvironmentVariable` | off | Blocks `NODE_OPTIONS` injection. Nothing in the app reads it. |
| `enableEmbeddedAsarIntegrityValidation` | on | The executable embeds the ASAR header hash and refuses a tampered `app.asar`. |
| `runAsNode` | on | `release-check` and `verify-portable` probe the packaged binary as Node. Turning it off also disables `process.fork` from the main process. |
| `onlyLoadAppFromAsar` | off | The site packager ships an unpacked `resources/app` folder, which this fuse would reject. |

Two fuses are deliberately left open. Closing `runAsNode` means moving the packaged smoke probes onto a different entry point first.

---

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| **NSIS: error writing temporary file** | Build into the per-user release folder. A copy inside a Low-integrity-labelled directory inherits restrictions that block Temp writes. |
| **The embedding key looks empty** | Look for **Key saved** and the masked placeholder. Saved keys are deliberately not filled back into the field. |
| **A model is missing from chat** | Fetch or enter it in Settings, tick **In chat**, save the connection. |
| **Responses are slow** | Check the model and endpoint, the tool durations, memory availability and any retry errors. A finished shell command is usually followed by another model request. |
| **A tool was denied** | Check the mode, the project scope and the deny rules. Auto does not override deny rules. |
| **Native SQLite fails to load** | Run `bun run rebuild:electron` and rebuild the app. |
| **An update is waiting** | Download it from GitHub Releases. Muse points at updates, it does not replace the running app. |

---

## Project map

```text
app/
  main/                 Electron lifecycle, IPC, settings, the credential vault
  renderer/             Chat, projects, dashboards, charts, model pickers, activity, themes
  harness/              Model loop, tools, Sentinel, sessions, data sources, research, CLI, MCP
  memory/               SQLite memory, retrieval, extraction, feedback
  design/               Design systems, templates, skills and craft rules
build/                  Application icon and branding
scripts/
  renderer/             TypeScript sources for the local browser bundles
  test/                 Packaging and release-check tests
  build-windows.mts     Windows release output and the builder wrapper
  release-check.mts     Reproducible package validation
  verify-portable.mts   Launches the packaged binary and probes it
docs/                   Integration notes and UI preview images
DESIGN.md               The interface direction: identity, tokens, mood
AGENTS.md               How to work in this repository
config.example.toml     Configuration reference
```

## Contributing

Small, focused changes are welcome. Describe the behavior you are changing, keep personal configuration out of the diff, and run the checks that cover it. `AGENTS.md` explains the layout, the pinned test contracts and the rules that do not bend (the vault holds secrets, the renderer never touches web storage, the policy gate fails closed).

## License

MIT. See [LICENSE](LICENSE).
