# MealKit-MCP

Stdio MCP server that lets an AI agent ask the running MealKit editor (`agent/` live service, engine `docs/DECISIONS.md` 2026-12-10). First version is **read + run + tuning edits in memory**: tuning changes are marked, undoable and never saved by the agent (the user saves or reverts); scenes and files are never changed (scenes are edited in MkRender).

Tools: `mealkit_state`, `mealkit_scene_objects`, `mealkit_world_state`, `mealkit_tuning`, `mealkit_tuning_set`, `mealkit_tuning_revert`, `mealkit_perf`, `mealkit_log`, `mealkit_play`, `mealkit_stop`, `mealkit_pause`, `mealkit_resume`, `mealkit_step`, `mealkit_capture`, and for a running game exe `mealkit_commands` / `mealkit_command` (the dev command table, also the in-game console on F2).

The bridge talks to the editor if one is running for the project, else to a game exe started from it (dev builds; shipping builds have no live server). The game's `agent/` has the same paths, except `play`/`stop` (409).

Register (Node 18+, no dependencies):

```
claude mcp add mealkit -- node /path/to/MealKit-MCP/server.mjs --project /path/to/game
```

The editor must be running that project; the bridge finds it through `<project>/build/live/editor-<pid>.json`. Test: `node --test test/`.
