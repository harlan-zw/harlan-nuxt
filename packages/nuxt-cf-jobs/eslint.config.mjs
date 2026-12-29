import antfu from '@antfu/eslint-config'

export default antfu({
  type: 'lib',
  rules: {
    'no-use-before-define': 'off',
    'node/prefer-global/process': 'off',
    'node/prefer-global/buffer': 'off',
    'ts/explicit-function-return-type': 'off',
    'e18e/prefer-static-regex': 'warn',
    'e18e/prefer-array-to-sorted': 'off',
  },
  ignores: [
    'CLAUDE.md',
    'docs/**',
    '.claude/skills/**',
    '.claude/worktrees/**',
    'test/fixtures/**',
  ],
}, {
  files: ['**/*.md/**'],
  rules: {
    'style/max-statements-per-line': 'off',
  },
}, {
  files: [
    '**/test/**/*.ts',
    '**/test/**/*.js',
    '**/tests/**/*.ts',
    '**/tests/**/*.js',
  ],
  rules: {
    'ts/no-unsafe-function-type': 'off',
    'no-console': 'off',
    'e18e/prefer-static-regex': 'off',
  },
}, {
  // A job must not end in failure without `failed`, settlement and a log entry.
  files: ['src/**/*.ts'],
  ignores: ['src/runtime/server/terminal.ts'],
  rules: {
    'no-restricted-syntax': [
      'error',
      'TSEnumDeclaration[const=true]',
      'TSExportAssignment',
      {
        selector: 'CallExpression[callee.property.name="failJob"], CallExpression[callee.name="failDurableJob"]',
        message: 'This ends the row and skips the job\'s `failed` callback. Call terminateDurableJob() from ./terminal instead.',
      },
    ],
  },
})
