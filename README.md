# AI Resource Monitor VS Code Extension

This extension adds a VS Code sidebar panel to monitor:

- CPU usage
- Memory usage
- GPU snapshot where available
- AI/dev processes such as `ollama`, `python`, `node`, `docker`, `code`, `java`
- Local servers/listening ports

It is open source under the MIT license.

## Install locally

```bash
npm install
npm run compile
```

Open this folder in VS Code and press:

```text
F5
```

This launches an Extension Development Host.

## Package as VSIX

```bash
npm install -g @vscode/vsce
npm install
npm run compile
vsce package
```

Then install the generated `.vsix` file in VS Code.

## Notes

GPU usage is OS-dependent:

- macOS: uses `powermetrics` if available, but may require sudo.
- Windows: uses `nvidia-smi` if NVIDIA GPU is installed.
- Linux: uses `nvidia-smi` if available.

This is a monitoring tool. It does not kill processes automatically.

## Open Source

- License: MIT (see the LICENSE file in the project root)
- Source code: this repository

## Download and Deploy Counter

This extension includes a public usage counter shown in the panel:

- Downloads: incremented once per machine on first activation.
- Deploys: incremented on extension activation (used as a deploy signal).

Counter data is stored on CountAPI using a shared public namespace so all users contribute to the same totals.
