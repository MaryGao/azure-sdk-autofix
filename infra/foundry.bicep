@description('Azure region for the Microsoft Foundry resource and project.')
param location string = resourceGroup().location

@description('Globally unique name for the Microsoft Foundry account (AIServices).')
param accountName string = 'aif-${uniqueString(resourceGroup().id)}'

@description('Name of the Microsoft Foundry project.')
param projectName string = 'azure-sdk-autofix'

@description('Model name to deploy (e.g. gpt-4.1).')
param modelName string = 'gpt-4.1'

@description('Model version to deploy.')
param modelVersion string = '2025-04-14'

@description('Deployment name used in FOUNDRY_MODEL_DEPLOYMENT.')
param modelDeploymentName string = modelName

@description('Tokens-per-minute capacity (in thousands) for GlobalStandard deployment.')
param modelCapacity int = 30

@description('Optional Entra ID object ID to grant the Azure AI User role on the Foundry account.')
param principalId string = ''

// Built-in role: Azure AI User
var azureAiUserRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '53ca6127-db72-4b80-b1b0-d745d6d5456d'
)

resource foundryAccount 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: accountName
  location: location
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    allowProjectManagement: true
    customSubDomainName: accountName
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
  }
}

resource foundryProject 'Microsoft.CognitiveServices/accounts/projects@2025-06-01' = {
  parent: foundryAccount
  name: projectName
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: projectName
    description: 'Microsoft Foundry project for azure-sdk-autofix'
  }
}

resource modelDeployment 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: foundryAccount
  name: modelDeploymentName
  dependsOn: [
    foundryProject
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: modelCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: modelName
      version: modelVersion
    }
  }
}

resource aiUserRoleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(principalId)) {
  name: guid(foundryAccount.id, principalId, azureAiUserRoleId)
  scope: foundryAccount
  properties: {
    principalId: principalId
    roleDefinitionId: azureAiUserRoleId
    principalType: 'User'
  }
}

output foundryAccountName string = foundryAccount.name
output foundryProjectName string = foundryProject.name
output foundryProjectEndpoint string = 'https://${foundryAccount.properties.customSubDomainName}.services.ai.azure.com/api/projects/${foundryProject.name}'
output modelDeploymentName string = modelDeployment.name
