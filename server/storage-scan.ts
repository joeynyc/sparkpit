const HOME_HEADER = "=== TOP HOME DIRECTORIES ===";
const DOCKER_HEADER = "=== DOCKER DISK ===";
const TOP_DIRECTORIES = 16;
const DOCKER_MARK = "docker: ";

/**
 * stdout is the report. Because `sort` says nothing until `du` is done, stderr meanwhile carries what was
 * found so far: docker's table, marked, and directories of 1 MB or more in du's own order. There are at
 * most 400 of those, which fits the output cap in ssh.ts even with the longest names.
 *
 * Runs under `timeout`, whose process group `kill 0` ends. That happens when stdin closes: sshd does not
 * stop a command whose client has left.
 */
export const STORAGE_SCAN = [
  "{ read -r _; kill 0; } <&0 & watcher=$!",
  `exec 3< <(docker system df 2>/dev/null | tee >(sed 's/^/${DOCKER_MARK}/' >&2))`,
  `echo '${HOME_HEADER}'`,
  "du -h --max-depth=2 ~ 2>/dev/null" +
    " | tee >(LC_ALL=C grep -a -m 400 --line-buffered '^[0-9.,]*[MGTPE][[:space:]]/' >&2; cat >/dev/null)" +
    ` | sort -hr | head -n ${TOP_DIRECTORIES}`,
  `echo '${DOCKER_HEADER}'`,
  "cat <&3",
  "kill $watcher",
].join("\n");

const SIZED_ROW = /^([\d.,]+)([MGTPE])\t\//;

/** What to show for a scan's output, complete or not. */
export function storageReport(stdout: string, stderr: string): string {
  // The header follows the sorted list, so from here on stdout has the real thing.
  if (stdout.includes(DOCKER_HEADER)) return stdout;
  const lines = stderr.split("\n");
  lines.pop(); // empty, or a line still arriving
  const directories = lines
    .flatMap((line) => {
      const [, number, unit] = SIZED_ROW.exec(line) ?? [];
      return unit ? [{ line, number: Number(number.replace(",", ".")), unit: "MGTPE".indexOf(unit) }] : [];
    })
    .sort((a, b) => b.unit - a.unit || b.number - a.number)
    .slice(0, TOP_DIRECTORIES)
    .map(({ line }) => line);
  const docker = lines.filter((line) => line.startsWith(DOCKER_MARK)).map((line) => line.slice(DOCKER_MARK.length));
  if (!directories.length && !docker.length) return stdout || stderr;
  return [
    "=== TOP HOME DIRECTORIES (SO FAR) ===",
    ...(directories.length ? directories : ["(none yet)"]),
    DOCKER_HEADER,
    ...(docker.length ? docker : ["(no answer yet)"]),
  ].join("\n");
}
