import createError from '@fastify/error'

export const InvalidSkillFileError = createError('PLT_INVALID_SKILL_FILE', 'Invalid bundled skill file: %s')
export const SkillFileNotFoundError = createError('PLT_SKILL_FILE_NOT_FOUND', 'Bundled skill file not found: %s')

export const SeaNodeVersionError = createError('PLT_SEA_NODE_VERSION', 'Building a SEA requires Node.js >=26.15.0.')
export const SeaDependencyError = createError(
  'PLT_SEA_DEPENDENCY_NOT_FOUND',
  'Cannot find installed dependency "%s" from "%s". Install dependencies with a node_modules layout before building a SEA.'
)
export const SeaPathError = createError(
  'PLT_SEA_UNSUPPORTED_PATH',
  'Cannot bundle source path: %s. Paths must stay inside the project or package, and source symlinks are not supported.'
)
export const SeaApplicationError = createError(
  'PLT_SEA_UNSUPPORTED_APPLICATION',
  'Cannot bundle application "%s": %s'
)
export const SeaBuildError = createError('PLT_SEA_BUILD_FAILED', 'Cannot build the executable: %s')
