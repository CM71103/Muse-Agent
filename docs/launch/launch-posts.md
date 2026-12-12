# Launch drafts

Drafts only. Nothing here has been posted. Edit them into your own words before posting: these communities spot pasted copy quickly, and they reply better to the author's voice.

Every claim below matches the app as of v0.1.17. If you change something, keep the privacy line precise: with a hosted chat model, the conversation goes to that provider.

---

## GitHub repository

**Description** (Settings, About):

> Windows AI agent that learns how you like answers from your local Claude Code, Codex, Cline and ChatGPT history. Built-in memory, approval gate, undo. MIT.

**Topics:**

`ai-agent` `desktop-app` `electron` `windows` `local-first` `llm` `agent-memory` `embeddings` `openai-compatible` `ollama`

To apply both from the terminal once you approve:

```powershell
gh repo edit CM71103/Muse-Agent --description "Windows AI agent that learns how you like answers from your local Claude Code, Codex, Cline and ChatGPT history. Built-in memory, approval gate, undo. MIT."
gh repo edit CM71103/Muse-Agent --add-topic ai-agent,desktop-app,electron,windows,local-first,llm,agent-memory,embeddings,openai-compatible,ollama
```

---

## Show HN

**Title** (80 characters max):

> Show HN: Muse, a Windows AI agent that learns your answer style from local chats

**Body:**

> I kept re-explaining to every new assistant how I like answers: short, no "Great question!", no recap at the end. The information was already on my disk, in months of Claude Code and Codex transcripts where I'd replied "perfect" to some answers and argued with others.
>
> Muse reads those transcripts on first run (Claude Code, Codex, Cline, ChatGPT exports), finds the answers you accepted, and compares them with your average answer on a few measurable traits: length, lists, headers, code blocks, hedging, polite openers, recaps, ending on a question. Where the accepted answers differ, it writes a rule into a local style guide. The guide stores metrics and rules only, never quotes or topics, and a test pins that.
>
> Grading in the app (thumbs up or down) adds rules too, and those take priority over what it learned from other tools. A rule needs at least two liked samples and a margin of two over disliked ones, so one bad day doesn't flip it.
>
> Other parts:
>
> - Memory with a bundled embedding model (BGE-small, int8 ONNX, about 34 MB), so recall works with no key and no per-token cost.
> - Every file write and command goes through an approval gate, and each run snapshots the files it touches so one click undoes it.
> - Any OpenAI-compatible endpoint for chat, including a local server.
> - In-app updates from GitHub releases.
>
> It's Electron, Windows only for now, MIT. The exe isn't code-signed yet, so SmartScreen will warn.
>
> https://github.com/CM71103/Muse-Agent
>
> I'd like to hear whether the style learning works on your history, and where it guesses wrong.

**Posting notes:** Tuesday to Thursday, around 8 to 10 am US Eastern. Stay in the thread for the first three hours and answer every question. Don't ask friends to upvote: HN detects it and buries the post.

---

## r/LocalLLaMA

**Title:**

> I built a desktop agent whose memory runs fully local (bundled BGE-small ONNX), and it learns answer style from your local chat logs

**Body:**

> Muse is a Windows agent (Electron, MIT) I've been building. Two parts might interest this sub:
>
> **Local embeddings in the box.** The installer ships BGE-small-en-v1.5 (int8 ONNX, 384 dims, about 34 MB) running on onnxruntime-node, so memory recall needs no API. Raw BGE cosine sits around 0.47 for unrelated pairs in my tests, so I rescale similarity above a floor of 0.45 before ranking. Ranking, budget and topic clustering adapt to your thumbs up and down.
>
> **Style learning from your own logs.** It reads Claude Code, Codex and Cline transcripts plus ChatGPT exports on your disk, finds answers you accepted ("perfect", "works", a thumbs up), and turns measurable differences into style rules. Everything is computed locally and the guide stores numbers and rules, not text.
>
> Chat goes to any OpenAI-compatible endpoint, so you can point it at Ollama (`http://localhost:11434/v1`), LM Studio or llama.cpp server and nothing leaves the machine. Tool calling quality depends on the model.
>
> Repo: https://github.com/CM71103/Muse-Agent
>
> Which local models are you finding reliable for tool calls? I'd like to test the agent loop against them.

**Before posting:** run one full session against a local model in Ollama yourself. Commenters here will try it on day one, and the first question will be which model you tested.

---

## X / LinkedIn (one clip per post)

Record 30 to 60 seconds of the real app, no music needed, captions on.

1. **Learn my style.** Ask the same question before and after pressing Learn my style. Caption:
   > Same question, same model. The second answer follows rules Muse learned from my own Claude Code history: no opener, no recap, half the length. All computed on my laptop.
2. **The approval gate.** Ask it to clean up a folder; show the approval prompt for a delete, then Undo. Caption:
   > Muse asks before it deletes anything, and every run can be undone in one click.
3. **Memory.** Mention a preference in one session, open a new one days later and watch it recall it. Caption:
   > Memory runs on a 34 MB embedding model bundled in the installer. No key, no per-token bill.

End each post with the repo link. Post them a few days apart, not as one thread.

---

## Technical write-up (dev.to or Hashnode)

**Title:** Shipping a 34 MB embedding model inside an Electron app

Outline, all from work already done:

1. Why: memory that needs a paid embedding key is memory most users never turn on.
2. Choosing the model: BGE-small int8, its licence, size against quality.
3. Running it: onnxruntime-node plus the pure-JS tokenizer, CLS pooling, L2 normalisation, the 512-token limit.
4. Packaging: `extraResources`, unpacking the native binary from asar, dropping other platforms' binaries, pinning model files by sha256.
5. Calibration: the 0.45 similarity floor and why raw cosine misleads with BGE.
6. Migration: re-indexing existing memories when the model changes.
7. Cost: the installer grew from about 130 MB to about 176 MB.
