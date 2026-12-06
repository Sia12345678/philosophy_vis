# Repository workflow

- Deployment is approved by default for changes that affect the published site or API. This includes `src/`, `public/`, `worker/`, `scripts/`, `index.html`, `package*.json`, the Vite/TypeScript config, and `wrangler.toml`.
- After a deployable change, run `npm run qa`. If it passes, commit only the task-related files, push to `main`, and monitor the `Deploy` workflow.
- Never include unrelated untracked files, generated QA output, `dist/`, or local secrets in a commit.
- Confirm both GitHub Pages and the Cloudflare Worker finish successfully after pushing. If deployment fails, fix the failure before reporting completion.
