# @phins/engine

**The local runtime powering PHINs Agent.**

Bring PHINs Agent into your development workflow. `@phins/engine` provides the local AI agent runtime and TypeScript client entry points for integrating your applications with PHINs Agent.

Built with TypeScript and powered by Bun, the package lets your application connect to an authenticated PHINs Agent service running on your machine.

## Installation

Install with Bun:

```bash
bun add @phins/engine
```

Or install with npm:

```bash
npm install @phins/engine
```

Run your application with **Bun 1.3.12 or later**. The package ships TypeScript source and requires Bun at runtime; Node.js alone is not supported.

## Client integration

Import the client through its package subpath:

```typescript
import { createPHINsClient } from "@phins/engine/transport/client/create";
```

The client connects to a running, authenticated local PHINs Agent service.

Package subpaths follow the engine’s source layout and may change between releases.

## CLI and TUI

To install and run the standalone PHINs Agent CLI or TUI, follow the **[PHINs Agent Quick Start](https://github.com/phins-group/phins-agent-cli/blob/eeda775c2859ae854a56331bfc674f12a1816ed9/docs/QUICKSTART.md)**.

## Attribution

Source commit: `eeda775c2859`.

See `NOTICE` and `THIRD_PARTY.md` for attribution and license terms.
