// Guards that cannot be seen from the code: what is actually committed to the repository.
//
// History: a link named node_modules was once committed by accident (the ignore rule only matched
// folders). The Docker build of the live app then failed, because it cannot copy a link over the
// folder it has just installed. This test fails if any link, or any node_modules, is committed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function git(args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: join(here, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null // not a git checkout (or git is missing): nothing to check
  }
}

void describe('what is committed to the repository', () => {
  const listing = git(['ls-files', '-s', '--full-name', '--', ':/'])
  const skip = listing === null ? 'not inside a git checkout' : false

  void it('contains no symbolic links', { skip }, () => {
    const links = (listing ?? '').split('\n').filter((line) => line.startsWith('120000 ')).map((line) => line.split('\t')[1])
    assert.deepEqual(links, [], 'a symbolic link is committed; links break the Docker build and point at paths that only exist on one machine')
  })

  void it('contains no installed packages', { skip }, () => {
    const paths = (listing ?? '').split('\n').map((line) => line.split('\t')[1] ?? '').filter((p) => /(^|\/)node_modules(\/|$)/.test(p))
    assert.deepEqual(paths, [])
  })
})
