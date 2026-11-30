export function uniqueBoardName(
  base: string,
  folder: string | undefined,
  boards: ReadonlyArray<{ name: string; folder?: string }>,
): string {
  const root = base.normalize('NFC').trim();
  const folderKey = folder?.normalize('NFC').toLocaleLowerCase() ?? '';
  const taken = new Set(
    boards
      .filter((board) => (board.folder?.normalize('NFC').toLocaleLowerCase() ?? '') === folderKey)
      .map((board) => board.name.normalize('NFC').toLocaleLowerCase()),
  );
  if (!taken.has(root.toLocaleLowerCase())) return root;
  let index = 2;
  while (taken.has(`${root} ${index}`.toLocaleLowerCase())) index += 1;
  return `${root} ${index}`;
}
