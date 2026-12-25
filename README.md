# MealKit-MCP

Stdio MCP server (Node, no build tree: `server.mjs`, 0.1.0, and the tests in `test/bridge.test.mjs`) that lets an AI agent ask the running MealKit editor (`agent/` live service, engine `docs/DECISIONS.md` 2026-12-10). First version is **read + run + tuning edits in memory**: tuning changes are marked, undoable and never saved by the agent (the user saves or reverts); scenes and files are never changed (scenes are edited in MkRender).

Tools: `mealkit_state`, `mealkit_scene_objects`, `mealkit_world_state`, `mealkit_tuning`, `mealkit_tuning_set`, `mealkit_tuning_revert`, `mealkit_perf`, `mealkit_log`, `mealkit_play`, `mealkit_stop`, `mealkit_pause`, `mealkit_resume`, `mealkit_step`, `mealkit_capture`, and for a running game exe `mealkit_commands` / `mealkit_command` (the dev command table, also the in-game console on F2).

Check tools, no editor needed: `mealkit_qa_reports`, `mealkit_qa_tests` (MkQA), `mealkit_check_scenes`, `mealkit_check_terrain` (MkRender), `mealkit_check_audio` (MkAudio), `mealkit_audio_recordings` (MkAudio: voices missing in a language, and placeholders), `mealkit_check_effects` (MkFx), `mealkit_effects` (reads `assets/effects/*.fx`), `mealkit_manager_list`, `mealkit_releases` (MealKit Manager). Need a desktop session: `mealkit_render`, `mealkit_effect_preview` (PNGs under `build/agent/`) and `mealkit_bake_probes` (the one tool that writes project files: `assets/probes/`). From the running game or a playing editor: `mealkit_ui_screens`, `mealkit_ui_values`. From the sound of the running game or the editor (live service `audio/`): `mealkit_audio_state` (voices, buses, dialogue lines, banks, rooms and portals, and which sounds were dropped and why; `since` gives only the new drops, and `notices` also what sounds and music did: started, ended, markers, beats), `mealkit_audio_play` (one event, with `param` and `value` or several `params`, numbers or state names, or as a dialogue line with `line`), `mealkit_audio_mix` (a `snapshot` with `on` and `intensity`, or the `output` preset, `""` for none), `mealkit_audio_music` (a `track` or playlist, a `section`, `next` or `stop`, with `at`), and `mealkit_audio_preview` (an unsaved events file as `text`, with lists to mute and solo events and buses; heard until `end`, until the file on disk changes, or until another tool previews; writes nothing). They run the tools built at `../<tool>/build/<os>/bin` (or `$MEALKIT_TOOLS/<tool>/...`) and, probe baking aside, write only under `build/`.

Workspace tools: `mealkit_project` (show or switch the project the other tools act on), `mealkit_build` (through `<workspace>/.claude/scripts/mk-build.ps1`: short answer, full log in `<build dir>/last_build.log`; `repo` and `config` optional), `mealkit_tests` (engine `mealkit_tests`, `only` areas; answers with failures and the summary). The workspace is the folder two levels up, or `MEALKIT_WORKSPACE`; the engine `<workspace>/MealKit` or `MEALKIT_ENGINE`.

The bridge talks to the editor if one is running for the project, else to a game exe started from it (dev builds; shipping builds have no live server). The game's `agent/` has the same paths, except `play`/`stop` (409).

Register (Node 18+, no dependencies):

```
claude mcp add mealkit -- node /path/to/MealKit-MCP/server.mjs --project /path/to/game
```

The editor must be running that project; the bridge finds it through `<project>/build/live/editor-<pid>.json`. Test: `node --test` in this folder.
