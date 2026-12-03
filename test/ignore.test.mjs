import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ignoreFile, probeIgnoreFile } from '../host/ignore.js'
import { runGit } from '../host/git.js'

const cases = []
const test = (name, run) => cases.push({ name, run })
const git = async (root, args, options) => (await runGit(root, args, options)).stdout.toString('utf8')
const put = async (root, name, text = 'local content\n') => {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await writeFile(path.join(root, name), text)
}
const add = (root, file) => git(root, ['--literal-pathspecs', 'add', '--', file])
const commit = (root) => git(root, ['-c', 'user.name=Ignore Test', '-c', 'user.email=ignore@example.invalid', 'commit', '-qm', 'fixture'])
async function fixture(run) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'dgp-ignore-'))
  const root = path.join(temporary, 'repo')
  await mkdir(root)
  try {
    await git(root, ['init', '-q'])
    await git(root, ['config', 'core.autocrlf', 'false'])
    await run(root, temporary)
  } finally {
    // This exact directory is owned by this test, created by mkdtemp above.
    assert(path.basename(temporary).startsWith('dgp-ignore-'))
    await rm(temporary, { recursive: true, force: true })
  }
}
const ignored = async (root, file) => (await runGit(root, ['check-ignore', '--no-index', '--quiet', '--', file], { allowFailure: true })).code === 0

test('untracked file: exact root rule, local file retained, no automatic add', () => fixture(async (root) => {
  await put(root, 'notes.txt')
  assert.deepEqual(await probeIgnoreFile(root, 'notes.txt'), { path: 'notes.txt', tracked: false })
  assert.deepEqual(await ignoreFile(root, 'notes.txt'), { path: 'notes.txt', tracked: false, stoppedTracking: false, rule: '/notes.txt', ignoreFile: '.gitignore' })
  assert(await ignored(root, 'notes.txt'))
  assert(!(await ignored(root, 'sub/notes.txt')))
  assert.equal(await readFile(path.join(root, 'notes.txt'), 'utf8'), 'local content\n')
  assert.equal(await git(root, ['ls-files', '-z']), '')
}))

test('committed file: report tracked; explicit stop removes only index and retains local modifications', () => fixture(async (root) => {
  await put(root, 'keep.txt', 'head\n'); await add(root, 'keep.txt'); await commit(root)
  await put(root, 'keep.txt', 'modified local\n')
  const first = await ignoreFile(root, 'keep.txt')
  assert.equal(first.tracked, true); assert.equal(first.stoppedTracking, false)
  assert.equal(await git(root, ['ls-files', '-z']), 'keep.txt\0')
  const result = await ignoreFile(root, 'keep.txt', { stopTracking: true })
  assert.equal(result.stoppedTracking, true)
  assert.equal(await git(root, ['ls-files', '-z']), '')
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'modified local\n')
  assert.deepEqual(await probeIgnoreFile(root, 'keep.txt'), { path: 'keep.txt', tracked: true })
  assert.equal((await ignoreFile(root, 'keep.txt', { stopTracking: true })).stoppedTracking, true)
}))

test('new staged file matching local can stop tracking without losing file', () => fixture(async (root) => {
  await put(root, 'new.txt'); await add(root, 'new.txt')
  assert.equal((await probeIgnoreFile(root, 'new.txt')).tracked, true)
  assert.equal((await ignoreFile(root, 'new.txt', { stopTracking: true })).stoppedTracking, true)
  assert.equal(await git(root, ['ls-files', '-z']), '')
  assert.equal(await readFile(path.join(root, 'new.txt'), 'utf8'), 'local content\n')
}))

test('distinct staged snapshot refuses stop; index, worktree and ignore rules preserved', () => fixture(async (root) => {
  await put(root, 'file.txt', 'head\n'); await add(root, 'file.txt'); await commit(root)
  await put(root, 'file.txt', 'staged unique\n'); await add(root, 'file.txt')
  await put(root, 'file.txt', 'worktree unique\n')
  await put(root, '.gitignore', '# existing\n')
  await assert.rejects(ignoreFile(root, 'file.txt', { stopTracking: true }), { code: 'stop-tracking-conflict' })
  assert.equal(await git(root, ['show', ':file.txt']), 'staged unique\n')
  assert.equal(await readFile(path.join(root, 'file.txt'), 'utf8'), 'worktree unique\n')
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), '# existing\n')
}))

test('new staged snapshot differing from local refuses stop', () => fixture(async (root) => {
  await put(root, 'new.txt', 'staged\n'); await add(root, 'new.txt'); await put(root, 'new.txt', 'local\n')
  await assert.rejects(ignoreFile(root, 'new.txt', { stopTracking: true }), { code: 'stop-tracking-conflict' })
  assert.equal(await git(root, ['show', ':new.txt']), 'staged\n')
  assert.equal(await readFile(path.join(root, 'new.txt'), 'utf8'), 'local\n')
}))

test('literal exact matching and escaped Chinese/glob/comment/space names', () => fixture(async (root) => {
  const files = ['中文目录/[a]!# 文档.txt', '!bang.txt', '#hash.txt', 'two words.txt', 'trailing ', ' leading', 'bracket[1].txt']
  if (process.platform !== 'win32') files.push('star*.txt', 'what?.txt', 'back\\slash.txt')
  for (const file of files) {
    await put(root, file)
    const result = await ignoreFile(root, file)
    assert(result.rule.startsWith('/'))
    assert(await ignored(root, file), 'not ignored: ' + file + ' rule=' + result.rule)
    assert.equal((await probeIgnoreFile(root, file)).tracked, false)
  }
  await put(root, 'bracket1.txt'); await add(root, 'bracket1.txt')
  assert.equal((await probeIgnoreFile(root, 'bracket[1].txt')).tracked, false, 'glob must not match neighboring tracked file')
  assert(!(await ignored(root, 'bracket1.txt')))
}))

test('duplicate, CRLF and original rules are preserved byte-for-byte', () => fixture(async (root) => {
  await put(root, 'x.txt')
  await put(root, '.gitignore', '# comment\r\n!keep.txt\r\nold-rule')
  await ignoreFile(root, 'x.txt')
  const expected = '# comment\r\n!keep.txt\r\nold-rule\r\n/x.txt\r\n'
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), expected)
  await ignoreFile(root, 'x.txt')
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), expected)
}))

test('existing rule canceled by later negation is re-appended at the end', () => fixture(async (root) => {
  await put(root, 'x.txt')
  await put(root, '.gitignore', '/x.txt\n!/x.txt\n')
  await ignoreFile(root, 'x.txt')
  assert(await ignored(root, 'x.txt'))
  const first = await readFile(path.join(root, '.gitignore'), 'utf8')
  assert.equal(first, '/x.txt\n!/x.txt\n/x.txt\n')
  await ignoreFile(root, 'x.txt')
  assert.equal(await readFile(path.join(root, '.gitignore'), 'utf8'), first)
}))

test('missing HEAD-tracked path with staged deletion still probes as tracked', () => fixture(async (root) => {
  await put(root, 'gone.txt'); await add(root, 'gone.txt'); await commit(root)
  await git(root, ['rm', '--', 'gone.txt'])
  assert.deepEqual(await probeIgnoreFile(root, 'gone.txt'), { path: 'gone.txt', tracked: true })
  const result = await ignoreFile(root, 'gone.txt', { stopTracking: true })
  assert.equal(result.tracked, true); assert.equal(result.stoppedTracking, true)
  assert.equal(await git(root, ['ls-files', '-z']), '')
}))

test('reject metadata, self, directories, escapes and control characters', () => fixture(async (root) => {
  await mkdir(path.join(root, 'folder'))
  await put(root, '.gitignore', '')
  for (const file of ['.git/config', '.gitignore', 'folder', '../outside', 'bad\nname', 'bad\rname', 'bad\0name', path.resolve(root, 'absolute')]) {
    await assert.rejects(probeIgnoreFile(root, file), undefined, 'must reject ' + JSON.stringify(file))
    await assert.rejects(ignoreFile(root, file), undefined, 'must reject ' + JSON.stringify(file))
  }
}))

test('external gitignore symlink is never followed', () => fixture(async (root, temporary) => {
  await put(root, 'x.txt')
  const outside = path.join(temporary, 'outside-ignore')
  await writeFile(outside, 'outside content\n')
  try { await symlink(outside, path.join(root, '.gitignore'), 'file') } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      // A junction can still prove the non-regular ignore-file boundary without symlink privileges.
      await symlink(temporary, path.join(root, '.gitignore'), 'junction')
    } else throw error
  }
  await assert.rejects(ignoreFile(root, 'x.txt'), { code: 'unsafe-ignore-file' })
  assert.equal(await readFile(outside, 'utf8'), 'outside content\n')
  assert.equal(await readFile(path.join(root, 'x.txt'), 'utf8'), 'local content\n')
}))

test('reject non-root repository location and cancellation', () => fixture(async (root) => {
  await mkdir(path.join(root, 'sub')); await put(root, 'sub/x.txt')
  await assert.rejects(ignoreFile(path.join(root, 'sub'), 'x.txt'), { code: 'not-repository-root' })
  const controller = new AbortController(); controller.abort()
  await assert.rejects(ignoreFile(root, 'sub/x.txt', { signal: controller.signal }), { code: 'aborted' })
}))

test('concurrent requests preserve both exact rules', () => fixture(async (root) => {
  await put(root, 'a.txt'); await put(root, 'b.txt'); await put(root, '.gitignore', '# existing\n')
  await Promise.all([ignoreFile(root, 'a.txt'), ignoreFile(root, 'b.txt')])
  assert(await ignored(root, 'a.txt')); assert(await ignored(root, 'b.txt'))
}))

test('nested negation reports ineffective rule before stopping tracking', () => fixture(async (root) => {
  await put(root, 'sub/keep.txt'); await add(root, 'sub/keep.txt'); await commit(root)
  await put(root, 'sub/.gitignore', '!keep.txt\n')
  await assert.rejects(ignoreFile(root, 'sub/keep.txt', { stopTracking: true }), { code: 'ignore-rule-ineffective' })
  assert.equal(await git(root, ['ls-files', '-z']), 'sub/keep.txt\0')
  assert.equal(await readFile(path.join(root, 'sub/keep.txt'), 'utf8'), 'local content\n')
}))

let failed = 0
for (const { name, run } of cases) {
  try { await run(); console.log('  ✓ ' + name) } catch (error) { failed++; console.error('  ✗ ' + name + '\n    ' + error.stack) }
}
console.log(`${cases.length - failed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
