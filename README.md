# MedDocument

ChatGPT app by **CathornAI**. ChatGPT writes a detailed project brief and shows it **inside the chat**: scroll, edit, tick «Непрерывный», press **Confirm**.

## Commands (type first in the message)
| Command | What it does |
|---|---|
| `/meddoc <idea>` | Main function: brief card with «Мышление GPT» and a proposal per section |
| `/md_info [question]` | Help: replies with the closest help point from `help.txt` |
| `/upg <idea>` | Upgrades the idea so it is more original |
| `/search_md` | Replies with the GitHub link (text after the command is ignored) |
| `/confirm_all <idea>` | Creates the brief, confirms it at once and starts the work |

ChatGPT has no native slash-command registry for third-party apps: the model recognises the commands from the server instructions and tool descriptions. Mention the app in the message if a command is not picked up.

## Run
```bash
npm install
GITHUB_URL=https://github.com/CathornAI/MedDocument npm start   # http://localhost:8000/mcp
```
Preview the card alone: open `widget.html`. Test tools: `npx @modelcontextprotocol/inspector`.

## Connect
Make the server public over HTTPS (Render, Railway, `ngrok http 8000`), enable developer mode in ChatGPT and add an app with `https://YOUR-DOMAIN/mcp`. Docs: https://developers.openai.com/apps-sdk

## Help points
`help.txt`: one point per line as `Title|Text`. Add lines to grow it; `/md_info` picks the closest one by keywords.

## Quality
`get_brief_guide` gives the rules; `show_brief` and `confirm_all` reject thin briefs and tell the model what to fix. Storage is in memory; briefs get a random id.
