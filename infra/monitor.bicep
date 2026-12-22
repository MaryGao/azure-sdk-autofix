@description('Azure region for the monitor hosting resources.')
param location string = resourceGroup().location

@description('Base name prefix for Container Apps Job and supporting resources.')
param namePrefix string = 'azsdk-autofix'

@description('Container image to run (e.g. myacr.azurecr.io/azure-sdk-autofix:latest).')
param containerImage string

@description('Cron expression (UTC) for the Azure Container Apps scheduled job.')
param cronExpression string = '*/5 * * * *'

@description('Microsoft Foundry project endpoint URL.')
param foundryProjectEndpoint string

@description('Optional Microsoft Foundry AIServices account name in the same resource group to grant Azure AI User role.')
param foundryAccountName string = ''

@description('GitHub token used to poll PRs (and optionally post comments when postGithubActions=true).')
@secure()
param githubToken string

@description('GitHub repository to monitor.')
param monitorRepo string = 'Azure/azure-sdk-for-js'

@description('Maximum number of open JS AutoPRs to check per sweep.')
param monitorPrLimit int = 20

@description('Azure Table Storage table name for monitor state.')
param stateTableName string = 'prmonitorstate'

@description('Run without calling Foundry when true.')
param dryRun bool = false

@description('Preview-first by default: set to true only to allow posting comments/replies to GitHub.')
param postGithubActions bool = false

@description('Comma-separated owners eligible for Fix Agent dispatch.')
param enabledFixOwners string = 'sdk,tooling'

@description('GitHub handle tagged on human escalations.')
param escalationMention string = '@MaryGao'

@description('Parent epic issue for newly discovered tooling issues.')
param toolingEpicIssue string = 'Azure/azure-sdk-for-js#41193'

// Built-in roles
var storageTableDataContributorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
)
var azureAiUserRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '53ca6127-db72-4b80-b1b0-d745d6d5456d'
)

var storageAccountName = toLower(take('st${replace(namePrefix, '-', '')}${uniqueString(resourceGroup().id)}', 24))

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageAccountName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource stateTable 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = {
  parent: tableService
  name: stateTableName
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${namePrefix}'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

resource containerAppsEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'cae-${namePrefix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

resource monitorJob 'Microsoft.App/jobs@2024-03-01' = {
  name: 'caj-${namePrefix}-monitor'
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    environmentId: containerAppsEnv.id
    configuration: {
      triggerType: 'Schedule'
      replicaTimeout: 600
      replicaRetryLimit: 1
      scheduleTriggerConfig: {
        cronExpression: cronExpression
        parallelism: 1
        replicaCompletionCount: 1
      }
      secrets: [
        {
          name: 'github-token'
          value: githubToken
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'pr-monitor'
          image: containerImage
          args: [
            'node'
            'dist/cli.js'
            'monitor'
            '--once'
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            {
              name: 'GITHUB_TOKEN'
              secretRef: 'github-token'
            }
            {
              name: 'MONITOR_REPO'
              value: monitorRepo
            }
            {
              name: 'MONITOR_PR_LIMIT'
              value: string(monitorPrLimit)
            }
            {
              name: 'STATE_STORE'
              value: 'azure-table'
            }
            {
              name: 'AZURE_STORAGE_TABLE_ENDPOINT'
              value: storageAccount.properties.primaryEndpoints.table
            }
            {
              name: 'AZURE_STORAGE_TABLE_NAME'
              value: stateTableName
            }
            {
              name: 'FOUNDRY_PROJECT_ENDPOINT'
              value: foundryProjectEndpoint
            }
            {
              name: 'DRY_RUN'
              value: string(dryRun)
            }
            {
              name: 'POST_GITHUB_ACTIONS'
              value: string(postGithubActions)
            }
            {
              name: 'ENABLED_FIX_OWNERS'
              value: enabledFixOwners
            }
            {
              name: 'ESCALATION_MENTION'
              value: escalationMention
            }
            {
              name: 'TOOLING_EPIC_ISSUE'
              value: toolingEpicIssue
            }
          ]
        }
      ]
    }
  }
}

resource tableContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, monitorJob.id, storageTableDataContributorRoleId)
  scope: storageAccount
  properties: {
    principalId: monitorJob.identity.principalId
    roleDefinitionId: storageTableDataContributorRoleId
    principalType: 'ServicePrincipal'
  }
}

resource existingFoundryAccount 'Microsoft.CognitiveServices/accounts@2025-06-01' existing = if (!empty(foundryAccountName)) {
  name: foundryAccountName
}

resource foundryAiUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(foundryAccountName)) {
  name: guid(existingFoundryAccount.id, monitorJob.id, azureAiUserRoleId)
  scope: existingFoundryAccount
  properties: {
    principalId: monitorJob.identity.principalId
    roleDefinitionId: azureAiUserRoleId
    principalType: 'ServicePrincipal'
  }
}

output monitorJobName string = monitorJob.name
output storageAccountName string = storageAccount.name
output stateTableEndpoint string = storageAccount.properties.primaryEndpoints.table
output monitorPrincipalId string = monitorJob.identity.principalId
