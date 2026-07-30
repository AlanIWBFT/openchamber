import fsp from 'node:fs/promises';

export async function installRemotePackage({ version, preferred, bunPath, npmPath, pathPrefix, userPrefix, shellQuote, chooseForkWebPackage, upload }) {
  const bunCommand = bunPath ? `${shellQuote(bunPath)} add -g "$tmp/web.tgz"` : null;
  const npmCommand = npmPath
    ? `mkdir -p "${userPrefix}" && PATH="$(dirname ${shellQuote(npmPath)}):$PATH" ${shellQuote(npmPath)} install -g --prefix "${userPrefix}" "$tmp/web.tgz"`
    : null;

  const commands = [];
  if (preferred === 'npm') {
    if (npmCommand) commands.push(npmCommand);
    if (bunCommand) commands.push(bunCommand);
  } else {
    if (bunCommand) commands.push(bunCommand);
    if (npmCommand) commands.push(npmCommand);
  }

  if (commands.length === 0) {
    throw new Error('Remote host has neither bun nor npm available');
  }

  const file = await chooseForkWebPackage?.();
  if (!file) throw new Error('Select a prebuilt OpenChamber fork Web tarball to install on the remote host.');
  const archive = await fsp.open(file, 'r');
  try {
    const script = [
      `export PATH="${pathPrefix}:$PATH"`,
      'set -eu', 'umask 077', 'tmp=$(mktemp -d)', `trap 'rm -f "$tmp/web.tgz"; rmdir "$tmp"' EXIT`,
      'cat > "$tmp/web.tgz"',
      `tar -xOzf "$tmp/web.tgz" package/package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0)); if(p.name!=="@openchamber/web" || p.version!==process.argv[1])process.exit(1)' ${shellQuote(version)}`,
      `tar -xOzf "$tmp/web.tgz" package/build/opencode-server/assets/manifest.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0)); if(p.distribution!=="openchamber")process.exit(1)'`,
      commands.map(command => `(${command})`).join(' || '),
    ].join('; ');
    await upload(script, archive.fd);
  } finally {
    await archive.close();
  }
}
