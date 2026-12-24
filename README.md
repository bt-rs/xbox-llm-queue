# xbox-llm-queue

Give your old Xbox a job. This is a queue and an [MCP](https://modelcontextprotocol.io) server that let Claude, or any other MCP client, hand bulk work to a small language model running on an Xbox in Developer Mode.

Claude says "label these 400 files", the job goes into a queue, the Xbox works through it, and Claude reads back only the results. The files never enter Claude's context.

The model runs in [Pithos](https://github.com/benmaster82/Pithos), a C inference engine by benmaster82 that runs LFM3-1.7B on the console's GPU. This repo is only the queue around it. On our Xbox One X it reads about 140 tokens a second and writes about 35.

No dependencies. Node 22 or later.

## What it handles for you

- **Long files.** Input that doesn't fit the model's window is read in parts, noted down, and combined.
- **Interruptions.** Every step is saved. If the console or your computer goes away, the job carries on where it stopped.
- **A stopped app.** If Pithos isn't answering, the worker starts it again through the Xbox Device Portal. Someone has to be signed in on the console.
- **File types.** Text, code, CSV, JSON and HTML. PDFs need `pdftotext` (from poppler). Word and RTF only work on a Mac. Files are copied as text when you queue the job, so you can move them afterwards.

## Set up

1. Put the Xbox in Developer Mode and install Pithos, with [its instructions](https://github.com/benmaster82/Pithos#xbox-one-and-series-s). Set an API key there.
2. Make the settings file:

   ```sh
   mkdir -p ~/.xbox-llm-queue && cp config.example.json ~/.xbox-llm-queue/config.json && chmod 600 ~/.xbox-llm-queue/config.json
   ```

   Put in the console's address and the API key. Set `contextTokens` to the window Pithos was started with.
3. Start the worker, and leave it running:

   ```sh
   node worker.mjs
   ```

4. Add the server to Claude Code:

   ```sh
   claude mcp add xbox -- node /full/path/to/xbox-llm-queue/server.mjs
   ```

If your Device Portal asks for a login, put `{"user": "...", "password": "..."}` in `~/.xbox-llm-queue/portal.json` and `chmod 600` it.

| Tool | Does |
|---|---|
| `queue_xbox_job` | Queues work: one answer from all files together, or one per file (`each`) |
| `ask_xbox` | Asks one thing and waits |
| `xbox_status` | Shows whether the console is up, its speed, and the queue |
| `xbox_jobs`, `xbox_result`, `cancel_xbox_job` | List, read, cancel |

`node worker.mjs --once` empties the queue and exits.

## What a model this small can do

Measured on our own work with LFM3-1.7B (Q6_K):

**Not writing.** About 95% of the code comments it wrote needed a rewrite, and about 5% of its game dialogue was usable. Fixing its drafts took longer than writing them.

**Not judgment either.** We asked it 417 short questions with known answers, over six kinds of question:

| Question | Right | Guessing would get |
|---|---|---|
| Which of 4 situations is this line about, when they're clearly different? | 57% | 25% |
| The same, when they're similar | 42% | 25% |
| The same, with 8 choices | 36% | 13% |
| Which of 4 kinds of person says this? | 61% | 25% |
| Does this line fit this situation? | 63% | 50% |
| Would a strict editor keep this line? | 55% | 50% |

There were about 70 questions of each kind, so each figure could be off by about 12 points. It does better than guessing on most of these, and not well enough to trust on its own.

**Leave room for the answer.** Even with reasoning off, it reasons in its reply first. We allowed 500 tokens, and 45 of 211 replies were cut off before the answer. With reasoning on `low` and 1,000 tokens, none were. It took twice as long, though, and got no more right overall (51%, against 54%). When it did finish with reasoning off, it was right 68% of the time. So treat a reply that hits the limit as "don't know".

**The rule we ended up with:** can a script check every answer? If so, it's a good job for the Xbox. If not, give it to something bigger.

## Good to know

- The queue sends your files' text to the console over plain HTTP. Keep it on a network you trust.
- Job folders in `~/.xbox-llm-queue/jobs` keep the instructions, notes and results until you delete them. The copied input is deleted when a job finishes.
- The Device Portal has a self-signed certificate, so the worker can't check that it's really your console.
- On a Mac, the worker keeps the computer awake while there's work and the console is up.
- The tests use stand-in servers: `node --test`. The version we run every day is an earlier copy of this one, with our settings built in. This cleaned-up copy hasn't been run against a console yet.
- Other servers with an OpenAI-style API plus `/health` and `/tokenize`, such as llama.cpp's, may work. We haven't tried.

MIT licence. Not affiliated with Microsoft, Liquid AI or Pithos. Written with [Claude Code](https://claude.com/claude-code).
