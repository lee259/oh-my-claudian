# Desktop lifecycle benchmark

Run `pnpm run build` and then `pnpm run check:desktop` on macOS with Obsidian installed. Set `OBSIDIAN_BIN` to override the executable. If Obsidian asks to trust a vault, check that it is the freshly printed temporary directory followed by `/ArchitectureQA`. Each sample uses a new profile and home. No provider credentials or real vault data are needed.

The runner copies the three production files into five disposable vaults. Each probe enables the plugin, waits for the active input, creates and closes 20 conversations, requests idle trimming after each close, disables the plugin and opens a fresh instance. More than three idle sessions plus the initial tab, surviving runtimes after unload, or a failed reload fail the run.

The reference samples in `baseline.json` come from the production tree of the listed commit. Compare medians only on equivalent hosts. Enable time ends when settings are available. Ready time includes enablement. Heap growth is the highest sampled renderer V8 heap during the workload minus the pre-enable heap. It includes other renderer activity and garbage awaiting collection. It cannot establish a leak or measure process RSS.

The runner writes samples and medians to `.context/desktop-results.json`. A median over 125% of its reference produces a warning for investigation. To refresh the reference, review each sample, repeat on a quiet machine, and record the exact host and source revision with the measured samples.

## Mixed history and reloads

Run `pnpm run check:desktop:mixed` after building. Each of five disposable profiles runs three enable/workload/unload cycles in the same renderer. Each cycle loads twelve synthetic Claude transcripts of 100 messages, keeps an unsent draft and an unanswered local approval detached, and reopens an evicted history. The probe waits for normal scheduled eviction. It checks that idle histories release their messages, the two protected sessions survive, the transcript files remain unchanged, and unload drains all runtimes.

Only mixed runs start the temporary renderer with exposed garbage collection. The probe measures the heap before plugin activation, while histories are open, immediately after shutdown settles, and after two explicit collections. The fixture directory is a sibling of the test vault inside the temporary profile root. The probe refuses to write to any other Claude home.

The report in `.context/mixed-results.json` contains raw rounds and the medians of four values:

- `sampledGrowth` measures the largest open-history sample above the initial heap.
- `unloadedGrowth` measures the last uncollected shutdown sample above the initial heap.
- `retainedBytes` measures the last collected heap above the initial heap.
- `reloadDelta` measures the difference between the last and first collected shutdown samples.

For each metric, growth over its reference must exceed both 25% of the absolute reference and 1 MiB to trigger a warning. The floor reduces noise around zero. Missing measurements, incorrect retention counts, and broken recovery fail the run. Heap warnings are advisory and should be reproduced on comparable machines before changing the reference. Keep this baseline separate from the empty workload.
