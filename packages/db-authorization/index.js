import fp from 'fastify-plugin'
import fastifyUser from 'fastify-user'
import leven from 'leven'
import { MissingNotNullableError, Unauthorized, UnauthorizedField } from './lib/errors.js'
import { findRule } from './lib/find-rule.js'
import { getRequestFromContext, getRoles } from './lib/utils.js'

const PLT_ADMIN_ROLE = 'platformatic-admin'

async function auth (app, opts) {
  app.register(fastifyUser, opts)
  const adminSecret = opts.adminSecret
  const roleKey = opts.rolePath || opts.roleKey || 'X-PLATFORMATIC-ROLE'
  const isRolePath = !!opts.rolePath // if `true` the role is intepreted as path like `user.role`
  const anonymousRole = opts.anonymousRole || 'anonymous'
  const roleMergeStrategy = opts.roleMergeStrategy || 'first-match'

  app.decorateRequest('setupDBAuthorizationUser', setupUser)

  async function setupUser () {
    const request = this

    await request.extractUser()

    let forceAdminRole = false
    if (adminSecret && request.headers['x-platformatic-admin-secret'] === adminSecret) {
      if (opts.jwt || opts.webhook) {
        forceAdminRole = true
      } else {
        request.log.info('admin secret is valid')
        request.user = new Proxy(request.headers, {
          get: (target, key) => {
            let value
            if (!target[key]) {
              const newKey = key.toLowerCase()
              value = target[newKey]
            } else {
              value = target[key]
            }

            if (!value && key.toLowerCase() === roleKey.toLowerCase()) {
              value = PLT_ADMIN_ROLE
            }
            return value
          }
        })
      }
    }

    if (forceAdminRole) {
      // We replace just the role in `request.user`, all the rest is untouched
      request.user = {
        ...request.user,
        [roleKey]: PLT_ADMIN_ROLE
      }
    }
  }

  const rules = opts.rules || []

  app.platformatic.addRulesForRoles = _rules => {
    for (const rule of _rules) {
      rules.push(rule)
    }
  }

  app.addHook('onReady', function () {
    function findNearestEntity (ruleEntity) {
      // There is an unknown entity. Let's find out the nearest one for a nice error message
      const entities = Object.keys(app.platformatic.entities)

      const nearest = entities.reduce(
        (acc, entity) => {
          const distance = leven(ruleEntity, entity)
          if (distance < acc.distance) {
            acc.distance = distance
            acc.entity = entity
          }
          return acc
        },
        { distance: Infinity, entity: null }
      )
      return nearest
    }

    const entityRules = {}
    // TODO validate that there is at most a rule for a given role
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]

      let ruleEntities = null
      if (rule.entity) {
        ruleEntities = [rule.entity]
      } else if (rule.entities) {
        ruleEntities = [...rule.entities]
      } else {
        throw new Error(`Missing entity in authorization rule ${i}`)
      }

      // The '*' wildcard applies the rule to all the entities.
      // Rules are evaluated in order, so more specific rules for the same
      // role must be defined before the wildcard one.
      if (ruleEntities.includes('*')) {
        const allEntities = Object.keys(app.platformatic.entities)
        ruleEntities = Array.from(new Set([...ruleEntities.filter(e => e !== '*'), ...allEntities]))
      }

      for (const ruleEntity of ruleEntities) {
        const newRule = { ...rule, entity: ruleEntity, entities: undefined }
        if (!app.platformatic.entities[newRule.entity]) {
          const nearest = findNearestEntity(ruleEntity)
          throw new Error(
            `Unknown entity '${ruleEntity}' in authorization rule ${i}. Did you mean '${nearest.entity}'?`
          )
        }

        if (!entityRules[ruleEntity]) {
          entityRules[ruleEntity] = []
        }
        entityRules[ruleEntity].push(newRule)
      }
    }

    for (const entityKey of Object.keys(app.platformatic.entities)) {
      const rules = entityRules[entityKey] || []
      const type = app.platformatic.entities[entityKey]

      // We have subscriptions!
      let userPropToFillForPublish
      let topicsWithoutChecks = false
      if (app.platformatic.mq) {
        for (const rule of rules) {
          const checks = rule.find?.checks
          if (typeof checks !== 'object') {
            topicsWithoutChecks = !!rule.find
            continue
          }
          const keys = Object.keys(checks)
          if (keys.length !== 1) {
            throw new Error(
              `Subscription requires that the role "${rule.role}" has only one check in the find rule for entity "${rule.entity}"`
            )
          }
          const key = keys[0]

          const val = typeof checks[key] === 'object' ? checks[key].eq : checks[key]
          if (userPropToFillForPublish && userPropToFillForPublish.val !== val) {
            throw new Error('Unable to configure subscriptions and authorization due to multiple check clauses in find')
          }
          userPropToFillForPublish = { key, val }
        }
      }

      if (userPropToFillForPublish && topicsWithoutChecks) {
        throw new Error(`Subscription for entity "${entityKey}" have conflictling rules across roles`)
      }

      // MUST set this after doing the security checks on the subscriptions
      if (adminSecret) {
        rules.push({
          role: PLT_ADMIN_ROLE,
          find: true,
          save: true,
          delete: true
        })
      }

      // If we have `fields` in save rules, we need to check if all the not-nullable
      // fields are specified
      checkSaveMandatoryFieldsInRules(type, rules)

      const kAuthorizedWrite = Symbol('authorizedWrite')

      // Fields returned when the caller does not select any, as the names used in rules
      const allFields = Object.keys(type.camelCasedFields)
      const primaryKeyFields = Array.from(type.primaryKeys, primaryKey => type.fields[primaryKey].camelcase)

      function useOriginal (skipAuth, ctx) {
        if (skipAuth === false && !ctx) {
          throw new Error('Cannot set skipAuth to `false` without ctx')
        }

        return skipAuth || !ctx
      }

      function normalizeWriteInput (input) {
        const normalized = {}
        for (const [key, value] of Object.entries(input)) {
          const field = type.camelCasedFields[key] || type.fields[key]
          if (!field) {
            // Preserve sql-mapper's public error for unknown input fields.
            type.fixInput({ [key]: value })
          }
          normalized[field.camelcase] = value
        }
        return normalized
      }

      async function authorizeWrite (ctx, fields, inputs, authorizedWrite) {
        // Upserts prepare their input before choosing insert or update. Reuse
        // that result only for the same input and context so defaults run once.
        if (
          authorizedWrite &&
          authorizedWrite.ctx === ctx &&
          authorizedWrite.inputs === inputs
        ) {
          checkReadableFields(authorizedWrite.rule, fields || allFields)
          checkFieldsFromRule(authorizedWrite.rule.save, fields || allFields)
          return authorizedWrite
        }

        const request = getRequestFromContext(ctx)
        const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)

        if (!rule.save) {
          throw new Unauthorized()
        }

        const isArray = Array.isArray(inputs)
        let normalizedInputs = (isArray ? inputs : [inputs]).map(normalizeWriteInput)

        checkReadableFields(rule, fields || allFields)
        checkFieldsFromRule(rule.save, fields || allFields)
        checkInputFromRuleFields(rule.save, isArray ? normalizedInputs : normalizedInputs[0])

        /* istanbul ignore else */
        if (rule.defaults) {
          for (const input of normalizedInputs) {
            for (const key of Object.keys(rule.defaults)) {
              const defaults = rule.defaults[key]
              if (typeof defaults === 'function') {
                input[key] = await defaults({ user: request.user, ctx, input })
              } else {
                input[key] = request.user[defaults]
              }
            }
          }

          // Defaults may use either database or API field names. Normalize once
          // more so aliases cannot override authorization-owned values.
          normalizedInputs = normalizedInputs.map(normalizeWriteInput)
        }

        return { ctx, request, rule, inputs: isArray ? normalizedInputs : normalizedInputs[0] }
      }

      async function authorizeUpsert (originalUpsert, opts = {}) {
        const { input, ctx, fields, skipAuth } = opts
        if (useOriginal(skipAuth, ctx) || input == null) {
          return originalUpsert(opts)
        }

        const authorizedWrite = await authorizeWrite(ctx, fields, input, opts[kAuthorizedWrite])
        return originalUpsert({
          ...opts,
          input: authorizedWrite.inputs,
          [kAuthorizedWrite]: authorizedWrite
        })
      }

      function hasAllPrimaryKeys (input) {
        return primaryKeyFields.every(key => input[key] !== undefined)
      }

      async function checkRowIsWritable (ctx, request, rule, input, fields, tx) {
        const whereConditions = {}
        for (const key of primaryKeyFields) {
          whereConditions[key] = { eq: input[key] }
        }

        const where = await fromRuleToWhere(ctx, rule.save, whereConditions, request.user)
        const found = await type.find({ where, ctx, fields, tx })

        if (found.length === 0) {
          throw new Unauthorized()
        }
      }

      app.platformatic.addEntityHooks(entityKey, {
        async find (originalFind, { where, ctx, fields, skipAuth, ...restOpts } = {}) {
          if (useOriginal(skipAuth, ctx)) {
            return originalFind({ ...restOpts, where, ctx, fields })
          }
          const request = getRequestFromContext(ctx)
          const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)
          checkFieldsFromRule(rule.find, fields || Object.keys(app.platformatic.entities[entityKey].fields))
          // The where and orderBy sent by the user are checked before the rule's own
          // checks are merged in: a rule may legitimately filter on a field (e.g. userId)
          // that the user is not allowed to read.
          checkWhereFromRule(rule.find, where)
          checkOrderByFromRule(rule.find, restOpts.orderBy)
          where = await fromRuleToWhere(ctx, rule.find, where, request.user)

          return originalFind({ ...restOpts, where, ctx, fields })
        },

        async count (originalCount, { where, ctx, skipAuth, ...restOpts } = {}) {
          if (useOriginal(skipAuth, ctx)) {
            return originalCount({ ...restOpts, where, ctx })
          }
          const request = getRequestFromContext(ctx)
          const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)
          checkWhereFromRule(rule.find, where)
          where = await fromRuleToWhere(ctx, rule.find, where, request.user)

          return originalCount({ ...restOpts, where, ctx })
        },

        upsert: authorizeUpsert,
        save: authorizeUpsert,

        async insert (originalInsert, { input, ctx, fields, skipAuth, [kAuthorizedWrite]: authorizedWrite, ...restOpts } = {}) {
          if (useOriginal(skipAuth, ctx) || input == null) {
            return originalInsert({ input, ctx, fields, ...restOpts })
          }

          const { inputs: normalizedInput } = await authorizeWrite(ctx, fields, input, authorizedWrite)
          return originalInsert({ input: normalizedInput, ctx, fields, ...restOpts })
        },

        async insertMany (originalInsertMany, { inputs, ctx, fields, skipAuth, ...restOpts } = {}) {
          if (useOriginal(skipAuth, ctx) || inputs == null) {
            return originalInsertMany({ inputs, ctx, fields, ...restOpts })
          }

          const { inputs: normalizedInputs } = await authorizeWrite(ctx, fields, inputs)
          return originalInsertMany({ inputs: normalizedInputs, ctx, fields, ...restOpts })
        },

        async update (originalUpdate, { input, ctx, fields, skipAuth, [kAuthorizedWrite]: authorizedWrite, ...restOpts } = {}) {
          if (useOriginal(skipAuth, ctx) || input == null) {
            return originalUpdate({ input, ctx, fields, ...restOpts })
          }

          const { request, rule, inputs: normalizedInput } = await authorizeWrite(ctx, fields, input, authorizedWrite)
          if (hasAllPrimaryKeys(normalizedInput)) {
            await checkRowIsWritable(ctx, request, rule, normalizedInput, fields, restOpts.tx)
          }
          return originalUpdate({ input: normalizedInput, ctx, fields, ...restOpts })
        },

        async delete (originalDelete, { where, ctx, fields, skipAuth, ...restOpts }) {
          if (useOriginal(skipAuth, ctx)) {
            return originalDelete({ where, ctx, fields, ...restOpts })
          }
          const request = getRequestFromContext(ctx)
          const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)

          checkReadableFields(rule, fields || allFields, where)
          // delete returns the deleted rows and accepts a where clause from the
          // user, so the rule's fields restrict both, as they do for find.
          checkFieldsFromRule(rule.delete, fields || allFields)
          checkWhereFromRule(rule.delete, where)
          where = await fromRuleToWhere(ctx, rule.delete, where, request.user)

          return originalDelete({ where, ctx, fields, ...restOpts })
        },

        async updateMany (originalUpdateMany, { where, ctx, fields, skipAuth, ...restOpts }) {
          if (useOriginal(skipAuth, ctx)) {
            return originalUpdateMany({ ...restOpts, where, ctx, fields })
          }
          const request = getRequestFromContext(ctx)
          const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)

          if (!rule.updateMany) {
            throw new Unauthorized()
          }
          checkReadableFields(rule, fields || allFields, where)
          // updateMany writes the input, filters with a where clause from the
          // user and returns the updated rows: the rule's fields restrict all three.
          checkFieldsFromRule(rule.updateMany, fields || allFields)
          if (restOpts.input) {
            checkInputFromRuleFields(rule.updateMany, restOpts.input)
          }
          checkWhereFromRule(rule.updateMany, where)
          where = await fromRuleToWhere(ctx, rule.updateMany, where, request.user)

          return originalUpdateMany({ ...restOpts, where, ctx, fields })
        },

        async getPublishTopic (original, opts) {
          const request = opts.ctx?.reply.request
          const originalTopic = await original(opts)
          if (userPropToFillForPublish && request) {
            return `/${userPropToFillForPublish.key}/${request.user[userPropToFillForPublish.val]}${originalTopic}`
          }
          return originalTopic
        },

        async getSubscriptionTopic (original, opts) {
          const { ctx, action } = opts
          const request = getRequestFromContext(ctx)
          const rule = await findRuleForRequestUser(ctx, rules, roleKey, anonymousRole, isRolePath, roleMergeStrategy)

          // Subscriptions follow the find rule: a role that cannot find the
          // entity cannot subscribe to its events.
          if (!rule.find) {
            throw new Unauthorized()
          }

          // A deleted event carries only the primary key and is delivered without
          // reading the row again, so nothing filters it after this point:
          // the primary key must be readable, and a find rule written as code
          // cannot be applied to it.
          if (action === 'delete') {
            if (typeof rule.find === 'function') {
              throw new Unauthorized()
            }
            checkFieldsFromRule(rule.find, primaryKeyFields)
          }

          const originalTopic = await original(opts)

          if (!userPropToFillForPublish) {
            return originalTopic
          }

          const { key, val } = userPropToFillForPublish
          const value = request.user?.[val]
          const hasValue = isValidTopicLevel(value)

          // A role whose find rule has no checks (such as platformatic-admin)
          // can read every row, so it may listen to every user's events.
          if (rule.find === true || (typeof rule.find === 'object' && !rule.find.checks)) {
            return `/${key}/${hasValue ? value : '+'}${originalTopic}`
          }

          // Any other role only sees the rows matching its check: it gets its
          // own topic and never the wildcard.
          if (!hasValue) {
            throw new Unauthorized()
          }
          return `/${key}/${value}${originalTopic}`
        }
      })
    }
  })
}

// A check on a user property that the user does not have must not match
// anything: in SQL `eq: null` would match the rows where the field is NULL
function assertCheckedUserProperties (checks, user) {
  for (const clauses of Object.values(checks)) {
    const properties = typeof clauses === 'string' ? [clauses] : Object.values(clauses ?? {})
    for (const property of properties) {
      const value = user?.[property]
      if (value === undefined || value === null) {
        throw new Unauthorized()
      }
    }
  }
}

async function fromRuleToWhere (ctx, rule, where, user) {
  if (!rule) {
    throw new Unauthorized()
  }
  const request = getRequestFromContext(ctx)
  /* istanbul ignore next */
  where = where || {}

  if (typeof rule === 'object') {
    const { checks } = rule

    /* istanbul ignore else */
    if (checks) {
      assertCheckedUserProperties(checks, request.user)
      for (const key of Object.keys(checks)) {
        const clauses = checks[key]
        if (typeof clauses === 'string') {
          // case: "userId": "X-PLATFORMATIC-USER-ID"
          where[key] = {
            eq: request.user[clauses]
          }
        } else {
          // case:
          // userId: {
          //   eq: 'X-PLATFORMATIC-USER-ID'
          // }
          // All the operators apply, e.g. { gt: 'X-MIN', lt: 'X-MAX' }
          const condition = {}
          for (const clauseKey of Object.keys(clauses)) {
            const clause = clauses[clauseKey]
            condition[clauseKey] = request.user[clause]
          }
          where[key] = condition
        }
      }
    }
  } else if (typeof rule === 'function') {
    where = await rule({ user, ctx, where })
  }
  return where
}

// A value used as a level of an MQEmitter topic: it must be present and must
// not contain the level separator or the wildcards, otherwise it would match
// other users' topics.
function isValidTopicLevel (value) {
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  if (typeof value === 'bigint') {
    return true
  }
  return typeof value === 'string' && value.length > 0 && !/[/+#]/.test(value)
}

async function findRuleForRequestUser (ctx, rules, roleKey, anonymousRole, isRolePath = false, roleMergeStrategy = 'first-match') {
  const request = getRequestFromContext(ctx)
  await request.setupDBAuthorizationUser()
  const roles = getRoles(request, roleKey, anonymousRole, isRolePath)
  const rule = findRule(rules, roles, roleMergeStrategy)
  if (!rule) {
    ctx.reply.request.log.warn({ roles, rules }, 'no rule for roles')
    throw new Unauthorized()
  }
  ctx.reply.request.log.trace({ roles, rule }, 'found rule')
  return rule
}

function checkFieldsFromRule (rule, fields) {
  if (!rule) {
    throw new Unauthorized()
  }
  const { fields: fieldsFromRule } = rule
  /* istanbul ignore else */
  if (fieldsFromRule) {
    for (const field of fields) {
      if (!fieldsFromRule.includes(field)) {
        throw new UnauthorizedField(field)
      }
    }
  }
}

// Write operations return the rows they change and delete and updateMany
// filter them with a where clause from the user: the fields that the find
// rule hides cannot be read through them either.
function checkReadableFields (rule, fields, where) {
  if (rule.find?.fields) {
    checkFieldsFromRule(rule.find, fields)
    checkWhereFromRule(rule.find, where)
  }
}

// A `fields` list on a find rule must also cover the fields referenced by the
// where clause, otherwise a hidden field can be read back through filters such
// as `where: { secret: { like: 'a%' } }` even though it cannot be selected.
function checkWhereFromRule (rule, where) {
  if (!rule) {
    throw new Unauthorized()
  }
  const { fields: fieldsFromRule } = rule
  if (!fieldsFromRule || !where) {
    return
  }
  for (const key of Object.keys(where)) {
    if (key === 'or') {
      for (const orPart of where[key]) {
        checkWhereFromRule(rule, orPart)
      }
      continue
    }
    if (!fieldsFromRule.includes(key)) {
      throw new UnauthorizedField(key)
    }
  }
}

// Sorting on a hidden field leaks its relative order, so orderBy is
// restricted to the same fields as the selection and the where clause.
function checkOrderByFromRule (rule, orderBy) {
  if (!rule) {
    throw new Unauthorized()
  }
  const { fields: fieldsFromRule } = rule
  if (!fieldsFromRule || !orderBy) {
    return
  }
  for (const { field } of orderBy) {
    if (!fieldsFromRule.includes(field)) {
      throw new UnauthorizedField(field)
    }
  }
}

const validateInputs = (inputs, fieldsFromRule) => {
  for (const input of inputs) {
    const inputFields = Object.keys(input)
    for (const inputField of inputFields) {
      if (!fieldsFromRule.includes(inputField)) {
        throw new UnauthorizedField(inputField)
      }
    }
  }
}

function checkInputFromRuleFields (rule, inputs) {
  const { fields: fieldsFromRule } = rule
  /* istanbul ignore else */
  if (fieldsFromRule) {
    if (!Array.isArray(inputs)) {
      // save
      validateInputs([inputs], fieldsFromRule)
    } else {
      // insert
      validateInputs(inputs, fieldsFromRule)
    }
  }
}

function checkSaveMandatoryFieldsInRules (type, rules) {
  // List of not nullable, not PKs field to validate save/insert when allowed fields are specified on the rule
  const mandatoryFields = Object.values(type.fields)
    .filter(k => !k.isNullable && !k.primaryKey)
    .map(({ camelcase }) => camelcase)

  for (const rule of rules) {
    const { entity, save } = rule
    if (save && save.fields) {
      const fields = save.fields
      for (const mField of mandatoryFields) {
        if (!fields.includes(mField)) {
          throw new MissingNotNullableError(mField, entity)
        }
      }
    }
  }
}

export default fp(auth)
export * as errors from './lib/errors.js'
