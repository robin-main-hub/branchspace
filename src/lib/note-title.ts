export function withLeadingTitle(markdown: string, title: string): string {
  return `# ${title}\n\n${markdown.replace(/^#+\s+.*\n*/, '')}`;
}
