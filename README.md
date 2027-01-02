# MealKit-MCP

Stdio MCP server (Node, no build tree: `server.mjs` with `process.mjs` (running programs), `picture.mjs` (PNGs for answers) and `docs.mjs` (search in the manual), and the tests in `test/bridge.test.mjs`; the version is in `mealkit-tool.txt`) that lets an AI agent ask the running MkEditor (`agent/` live service, engine `docs/DECISIONS.md` 2026-12-10). Tuning changes stay **in memory**: they are marked, undoable and never saved by the agent (the user saves or reverts). Project files change **only through the tool they belong to**, after its checks, with a preview and undo (engine `docs/DECISIONS.md` 2026-12-25).

Tools: `mealkit_state`, `mealkit_scene_objects`, `mealkit_world_state`, `mealkit_tuning`, `mealkit_tuning_set`, `mealkit_tuning_revert`, `mealkit_perf`, `mealkit_log`, `mealkit_play`, `mealkit_stop`, `mealkit_pause`, `mealkit_resume`, `mealkit_step`, `mealkit_capture`, and for a running game exe `mealkit_commands` / `mealkit_command` (the dev command table, also the in-game console on F2).

Project files, no editor needed: `mealkit_assets` (the scenes, prefabs, screens, effects, tables, `sounds.events` and scenario tests there are), `mealkit_asset_read` (one of them, with the `base` that names its text), `mealkit_asset_edit` and `mealkit_asset_undo`. An edit is a list of `{old, new}` parts, or `text` for a whole file. Without `write: true` it is a preview: the difference and the warnings. The tool the file belongs to checks the new text and writes it (`--write`, MealKit-Contract `docs/CONTRACT.md` "Writing asset files"); a mistake the change brings in stops it. `mealkit_asset_undo` takes back the last write of a file, up to 20, as long as nobody changed the file since.

| Files | Tool (from version) | Checked |
|---|---|---|
| `.scene`, `.prefab` | MkRender 0.28 | every line, ids, prefab links; warnings for missing models and unknown object kinds |
| `.ui` | MkUI 0.31 | every line, names of the theme, for the theme and components also the screens with them; warnings for cut texts |
| `.fx` | MkFx 0.8 | every line, ranges, and the effects that start from it |
| `sounds.events` | MkAudio 0.20 | every line, and what `MkAudio --check` says |
| `.table` | MkEditor of engine 0.9.69 | every line, fields, values and row references, when the project's game code is built for the editor (else the answer says they weren't checked) |
| `tests/<name>.scenario` | MkQA 0.9 | every line, and that its recording is there; warnings for a missing scene and checks after the last tick. Field names are checked when the test runs |

Assets by path, no editor needed: `mealkit_asset_uses` lists every place that names an asset, `mealkit_asset_rename` renames or moves it (or a folder) and changes all these places, `undo: true` takes the newest rename back. Without `write: true` it is a preview. They run whichever of MkRender 0.30, MkUI 0.33, MkFx 0.10 and MkAudio 0.22 is there, or the MkEditor of engine 0.9.71 (MealKit-Contract `docs/CONTRACT.md` "Asset references").

Translations of game text, no editor needed (the engine's `tools/translate.ps1`, so it needs an engine that has it): `mealkit_translation_status`, `mealkit_translation_todo` (the lines of a language that are new or whose source changed) and `mealkit_translation_write` (drafts for them: a preview, then `write: true`; `undo: true` takes the newest write back). The agent is the translator, so nothing goes to another service and no key is needed. A line a person wrote or reviewed is never overwritten. Approving is left to a person (`translate.ps1 approve`).

Manual, nothing needed: `mealkit_docs_search` looks for words in the MealKit Engine manual and in the engine's code index (the `API.txt` files: every public declaration with its header), `mealkit_docs_read` reads a page or one section of it. The same pages are MCP resources, `mealkit://manual/<path>` and `mealkit://api/<name>`. The manual is the first of `$MEALKIT_DOCS`, `<workspace>/MealKit-Docs`, `../MealKit-Docs` and `docs/` in this folder (a download has it there); the code index is that of the project's engine.

Tests and reports, no editor needed (MkQA 0.9):

- `mealkit_qa_reports` lists bug reports, crash reports and replays. `mealkit_qa_report` shows one: its values, the call stack of a crash, the end of the log and the screenshot.
- `mealkit_qa_open` opens a report or replay in MkEditor at its tick, for the user (needs a desktop session). `mealkit_qa_make_scenario` makes a test of it, with its recording and one check per value.
- `mealkit_scenario_fields` lists what a test can check, with the values after a tick, from the game itself. `mealkit_asset_edit` with `tests/<name>.scenario` writes the test.
- `mealkit_qa_tests` runs all tests, or `test`, `tags`, a `suite`; `repeat` and `retry` find the ones that fail only sometimes, `random` presses random buttons for so many runs. `mp_test: true` plays over the network with every combination of `clients`, `lag`, `jitter` and `loss`. It needs the game's Release build and never changes expected values.

Check tools, no editor needed: `mealkit_check_project` (every file of the project at once, through MkQA 0.11), `mealkit_check_scenes`, `mealkit_check_terrain` (MkRender), `mealkit_check_audio` (MkAudio: loudness against the golden files, or with `problems` or `strict` the mistakes in the events file, names the code plays that no event has, and events nothing plays), `mealkit_audio_recordings` (MkAudio: voices missing in a language, and placeholders), `mealkit_check_effects` (MkFx), `mealkit_effects` (reads `assets/effects/*.fx`), `mealkit_manager_list`, `mealkit_releases` (MkManager). Need a desktop session: `mealkit_render`, `mealkit_effect_preview` (pictures, also saved under `build/agent/`) and `mealkit_bake_probes` (writes `assets/probes/`). From the running game or a playing editor: `mealkit_ui_screens`, `mealkit_ui_values`. From the sound of the running game or the editor (live service `audio/`): `mealkit_audio_state` (voices, buses, dialogue lines, banks, rooms and portals, and which sounds were dropped and why; `since` gives only the new drops, `cpu` measures the audio thread and the effects of each bus, and `notices` also what sounds and music did: started, ended, markers, beats), `mealkit_audio_play` (one event, with `param` and `value` or several `params`, numbers or state names, or as a dialogue line with `line`), `mealkit_audio_mix` (a `snapshot` with `on` and `intensity`, or the `output` preset, `""` for none), `mealkit_audio_music` (a `track` or playlist, a `section`, `next` or `stop`, with `at`), `mealkit_audio_record` (`start`, `stop`, `save`, `summary`: what the mixer did over time, as a file for MkAudio under `build/agent/audio/`), and `mealkit_audio_preview` (an unsaved events file as `text`, with lists to mute and solo events and buses; heard until `end`, until the file on disk changes, or until another tool previews; writes nothing). They run the tools built at `../<tool>/build/<os>/bin`, or else the ones MkManager installed at `../<tool>` (`$MEALKIT_TOOLS` is another folder to look in instead of `..`) and, probe baking and `mealkit_asset_edit` aside, write only under `build/`.

Workspace tools: `mealkit_project` (show or switch the project the other tools act on), `mealkit_build` (through `<workspace>/.claude/scripts/mk-build.ps1`: short answer, full log in `<build dir>/last_build.log`; `repo` and `config` optional), `mealkit_tests` (engine `mealkit_tests`, `only` areas; answers with failures and the summary). The workspace is the folder two levels up, or `MEALKIT_WORKSPACE`; the engine `<workspace>/MealKit` or `MEALKIT_ENGINE`.

## Protocol

- **Versions**: MCP 2026-07-28 (no handshake, `server/discover`), and with `initialize` 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05.
- **Pictures**: `mealkit_capture`, `mealkit_render` (the first 6), `mealkit_effect_preview` and `mealkit_qa_report` answer with the picture itself, at most 1568 pixels wide or high; the file on disk keeps its size. `image: false` leaves it out.
- **Marks**: every tool says whether it only reads (`readOnlyHint`) and whether it can change or take back someone's work (`destructiveHint`), so a client can ask before those. Required arguments are marked, and a missing, unknown or wrong one is refused by name before anything runs.
- **Progress**: a client that sends a progress token hears how far tests, builds and renders are.
- **Cancel**: a cancelled call stops the program it started, with everything that one started. A write to project files that has begun is finished.

## Running it

The bridge talks to the editor if one is running for the project, else to a game exe started from it (dev builds; shipping builds have no live server). The game's `agent/` has the same paths, except `play`/`stop` (409).

Install it with MkManager (Tools page): **Copy Command** on its card gives the line below with the installed folder and the chosen project. It needs [Node.js](https://nodejs.org) 18 or newer and nothing else. From a checkout:

```
claude mcp add mealkit -- node /path/to/MealKit-MCP/server.mjs --project /path/to/game
```

The editor must be running that project; the bridge finds it through `<project>/build/live/editor-<pid>.json`. Test: `node --test` in this folder.

Package: `node scripts/stage.mjs <empty folder> [<MealKit-Docs folder>]` copies what a download needs, with the manual (from `../MealKit-Docs` when no folder is given and it is there), and the engine's `tools/package_tool.ps1 -Folder <folder>` makes the zip (MealKit-Releases does both). A new version is the `version` line of `mealkit-tool.txt`.
