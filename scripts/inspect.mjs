import { readFile } from 'node:fs/promises'

const input = process.argv[2] ?? new URL('../data/inputs.json', import.meta.url)
const records = JSON.parse(await readFile(input, 'utf8'))
for (const [name, content] of Object.entries(records)) {
  if (Array.isArray(content)) console.log(name, content.length, '条')
}
