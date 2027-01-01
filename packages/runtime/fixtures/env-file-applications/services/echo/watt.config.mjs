// The configuration is evaluated with the environment the loader resolved for this application,
// so the option shows which env files that environment was built from.
export default {
  module: '@platformatic/service',
  plugins: {
    paths: [
      {
        path: 'plugin.js',
        options: {
          value: process.env.PLT_ENV_FILE_VALUE ?? null
        }
      }
    ]
  }
}
