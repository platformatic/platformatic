import fp from 'fastify-plugin'
import mercurius from 'mercurius'
import { fetchGraphqlSubgraphs } from './graphql-fetch.js'

// The persisted queries of the composed schema, as Mercurius takes them: a provider given as
// { type: 'automatic' }, as a JSON configuration can, is the automatic default of Mercurius,
// and any other provider is passed on as it is.
function persistedQueryOptions ({ persistedQueries, onlyPersisted, persistedQueryProvider } = {}) {
  const options = {}
  if (persistedQueries !== undefined) {
    options.persistedQueries = persistedQueries
  }
  if (onlyPersisted !== undefined) {
    options.onlyPersisted = onlyPersisted
  }
  if (persistedQueryProvider?.type === 'automatic') {
    options.persistedQueryProvider = mercurius.persistedQueryDefaults.automatic(persistedQueryProvider.maxSize)
  } else if (persistedQueryProvider !== undefined) {
    options.persistedQueryProvider = persistedQueryProvider
  }
  return options
}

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
    graphiql: opts.graphql?.graphiql,
    ...persistedQueryOptions(opts.graphql)
  }
  if (applications.length > 0) {
    const graphqlSupergraph = await fetchGraphqlSubgraphs(applications, opts.graphql, app)
    graphqlConfig.schema = graphqlSupergraph.sdl
    graphqlConfig.resolvers = graphqlSupergraph.resolvers
    graphqlConfig.subscription = false // TODO support subscriptions, will be !!opts.graphql.subscriptions
    app.graphqlSupergraph = graphqlSupergraph
  }

  await app.register(mercurius, graphqlConfig)
}

export const graphqlGenerator = fp(graphqlGeneratorPlugin)
