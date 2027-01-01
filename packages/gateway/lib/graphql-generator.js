import fp from 'fastify-plugin'
import mercurius from 'mercurius'
import { mergeCacheControl } from './cache-control.js'
import { fetchGraphqlSubgraphs, kSubgraphCacheControl } from './graphql-fetch.js'

async function graphqlGeneratorPlugin (app, opts) {
  if (!opts.applications.some(s => s.graphql)) {
    return
  }

  const applications = []

  for (const application of opts.applications) {
    if (!application.graphql) {
      continue
    }
    applications.push(application)
  }

  const graphqlConfig = {
    graphiql: opts.graphql?.graphiql
  }
  if (applications.length > 0) {
    const graphqlSupergraph = await fetchGraphqlSubgraphs(applications, opts.graphql, app)
    graphqlConfig.schema = graphqlSupergraph.sdl
    graphqlConfig.resolvers = graphqlSupergraph.resolvers
    graphqlConfig.subscription = false // TODO support subscriptions, will be !!opts.graphql.subscriptions
    app.graphqlSupergraph = graphqlSupergraph
  }

  await app.register(mercurius, graphqlConfig)

  // A GET answer without errors gets the cache-control of the answers of the applications to it.
  // A POST gets none, as no shared cache stores it.
  if (opts.graphql?.cacheControl) {
    app.graphql.addHook('onResolution', async (execution, context) => {
      const { reply } = context
      const parts = reply.request[kSubgraphCacheControl]
      if (reply.request.method !== 'GET' || execution.errors?.length || !parts) {
        return
      }
      const cacheControl = mergeCacheControl(parts)
      if (cacheControl) {
        reply.header('cache-control', cacheControl)
      }
    })
  }
}

export const graphqlGenerator = fp(graphqlGeneratorPlugin)
