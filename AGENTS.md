# AGENTS.md

Rules for all agents working in `TomatoLive`:

- `PROJECT_BRIEF.md` is the source of truth.
- Work one phase at a time and wait for my approval.
- Never change required API endpoints or JSON response shapes.
- Dispatch must never run inside an HTTP request.
- Never commit secrets or weaken tests.
- Never claim something works without running it.
