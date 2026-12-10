// Fails early with a clear message when the iffectui submodule was not checked out.
import { existsSync } from 'node:fs';

if (!existsSync(new URL('../iffectui/src/agents-ui/styles.css', import.meta.url))) {
  console.error('\niffectui-dashboard: the iffectui submodule is missing. Run:\n\n  git submodule update --init --recursive\n');
  process.exit(1);
}
