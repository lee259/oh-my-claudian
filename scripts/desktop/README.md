# Desktop lifecycle benchmark

Run `pnpm run build` and then `pnpm run check:desktop` on macOS with Obsidian installed. Set `OBSIDIAN_BIN` to override the executable. If Obsidian asks to trust a vault, check that it is the freshly printed temporary directory followed by `/ArchitectureQA`. Each sample uses a new profile and home. No provider credentials or real vault data are needed.

The runner copies the three production files into five disposable vaults. Each probe enables the plugin, waits for the active input, creates and closes 20 conversations, requests idle trimming after each close, disables the plugin and opens a fresh instance. More than three idle sessions plus the initial tab, surviving runtimes after unload, or a failed reload fail the run.

The reference samples in `baseline.json` come from the production tree of the listed commit. Compare medians only on equivalent hosts. Enable time ends when settings are available. Ready time includes enablement. Heap growth is the highest sampled renderer V8 heap during the workload minus the pre-enable heap. It includes other renderer activity and garbage awaiting collection. It cannot establish a leak or measure process RSS.

The runner writes samples and medians to `.context/desktop-results.json`. A median over 125% of its reference produces a warning for investigation. To refresh the reference, review each sample, repeat on a quiet machine, and record the exact host and source revision with the measured samples.
