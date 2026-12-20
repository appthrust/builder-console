import { platformApiRouter } from '@appthrust/api-schema/platform-api-router'
import { platformContract } from '../define'

const explanation = platformApiRouter.platformApiGetApplicationAuthorityExplanation['~orpc'].outputSchema
if (!explanation) throw new Error('Application authority response schema is required')

// Only keep the operation hints. Grant provenance and subject identities do not
// belong in the screen's cache, and DB policy is still checked on each request.
export const applicationOperationsContract = (projectId: string, application: string) => platformContract({
  operationId: 'platformApiGetApplicationAuthorityExplanation',
  method: 'GET',
  routeTemplate: '/api/v1/projects/{id}/applications/{app}/authority/explanation',
  successStatuses: [200],
  reader: explanation
    .refine((answer) => answer.projectId === projectId && answer.application === application, { path: ['application'] })
    .transform(({ canManage, actions }) => {
      const allowed = new Set(actions.map((entry) => entry.action))
      return {
        // project.manage on this exact Application: hand its development and operations management to someone else.
        manage: canManage,
        editEnvironment: allowed.has('project.application.write'),
        // Preparing the app's first URL needs management of this application and network writes on it.
        prepareFirstUrl: canManage && allowed.has('project.network.write'),
        readData: allowed.has('project.database.read') && allowed.has('project.database.data.read'),
        writeData: allowed.has('project.database.write') && allowed.has('project.database.data.write'),
      }
    }),
})
