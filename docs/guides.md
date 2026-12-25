# How-to Guides

Welcome to the Platformatic guides! These practical guides help you solve specific problems and implement features in your Platformatic applications.

## Application Development

### Building Applications
- **[Build a Modular Monolith](./guides/build-modular-monolith.md)** - Create a comprehensive library application with multiple Platformatic DB and Gateway services, learn API composition and client generation
- **[Generate Frontend Code for REST APIs](./guides/generate-frontend-code-to-consume-platformatic-rest-api.md)** - Auto-generate TypeScript clients for your Platformatic REST APIs
- **[Using Watt with Node Config](./guides/using-watt-with-node-config.md)** - Integrate Node.js configuration management with Watt applications
- **[Use Watt with AI Coding Agents](./guides/use-watt-with-ai-agents.md)** - Let an AI coding agent set up, configure, and deploy Watt using the official Agent Skill

### Caching & Performance
- **[Cache HTTP responses](./guides/cache-with-platformatic-watt.md)** - Cache responses and invalidate them by tag or route
- **[Share a product cache between Watt applications](./guides/cache-application-data.md)** - Cache catalog reads in a Fastify storefront and invalidate them when a price changes
- **[Profiling with Watt](./guides/profiling-with-watt.md)** - Profile and optimize your Watt applications for better performance
- **[Capture Flamegraphs on Health Events](./guides/capture-flamegraphs-on-health-events.md)** - Automatically capture CPU profiles when workers become unhealthy and upload them to S3
- **[Debugging with REPL](./guides/debugging-with-repl.md)** - Debug applications interactively using the built-in REPL

### Multi-Repository & Scaling
- **[Use Watt with Multiple Repositories](./guides/use-watt-multiple-repository.md)** - Manage Watt applications across multiple repositories
- **[Watt Architecture Patterns](./guides/watt-architecture-patterns.md)** - Choose between pyramid and funnel architectures for Watt applications
- **[Scheduler](./guides/scheduler.md)** - Implement scheduled tasks and background jobs in your applications

## Framework Integration

- **[Capabilities](./guides/capabilities.md)** - Understand and use Platformatic's framework integration capabilities
- **[Frameworks](./guides/frameworks.md)** - Integrate with popular frontend and backend frameworks
- **[Run Next.js Image Optimizer as a Dedicated Service](./guides/next-image-optimizer.md)** - Set up a standalone `/_next/image` service with local fallback resolution

## Deployment & Operations

### Deployment
- **[Dockerize a Watt App](./guides/deployment/dockerize-a-watt-app.md)** - Create Docker containers for your Watt applications
- **[Kubernetes Readiness & Liveness](./guides/deployment/k8s-readiness-liveness.md)** - Configure health checks for Kubernetes deployments
- **[TypeScript Deployment](./guides/deployment/compiling-typescript.md)** - Deploy TypeScript-based Platformatic applications
- **[Deploy Next.js in Kubernetes with Watt](./guides/deployment/nextjs-in-k8s.md)** - Deploy Next.js in Kubernetes with Watt

## Monitoring & Observability

### Logging
- **[Logging Configuration](./guides/logging.md)** - Configure comprehensive logging for different environments and use cases
- **[Logging to Elasticsearch](./guides/logging-to-elasticsearch.md)** - Set up centralized logging with Elasticsearch and Kibana

### Metrics & Monitoring
- **[Metrics with Prometheus & Grafana](./guides/metrics.md)** - Set up monitoring dashboards with Prometheus and Grafana
- **[Distributed Tracing](./guides/distributed-tracing.md)** - Implement distributed tracing across your microservices
- **[Datadog Tracing](./guides/datadog.md)** - Trace requests across multiple Watt applications and worker threads with Datadog

## Management & Tools

- **[CLI Management](./guides/cli-managing.md)** - Master the Platformatic CLI tools for efficient development workflows

## Getting Help

If you can't find what you're looking for in these guides:

1. Check the [Reference Documentation](./reference.md) for detailed API specifications
2. Try the [Getting Started tutorials](./getting-started/quick-start.md) for step-by-step learning
3. Visit our [GitHub repository](https://github.com/platformatic/platformatic) for community support

## Contributing

Found an issue with a guide or want to contribute a new one? Check out our [Contributing Guide](./contributing/contributing.md) to learn how to help improve the documentation.
