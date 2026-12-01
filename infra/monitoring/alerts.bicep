// Azure Monitor alert rules for the Hospital AI IVR (Application Insights).
//
// Deploy into the resource group that holds the Application Insights resource:
//   az deployment group create -g <rg> -f infra/monitoring/alerts.bicep \
//     -p appInsightsName=<name> actionGroupId=<action-group-resource-id>
//
// The action group (email / SMS / Teams to the on-call person) is created
// separately. Not deployed or validated against a live subscription from
// this repository — review thresholds with the hospital before use.

@description('Name of the Application Insights resource the backend reports to.')
param appInsightsName string

@description('Resource id of the action group to notify.')
param actionGroupId string

param location string = resourceGroup().location

resource appInsights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: appInsightsName
}

var rules = [
  {
    name: 'ivr-emergency-no-destination'
    description: 'An emergency call found no emergency or backup number. Callers only heard the advice to dial emergency services.'
    severity: 0
    query: 'traces | where message has "EMERGENCY call with no emergency or backup number configured"'
    threshold: 0
    window: 'PT5M'
  }
  {
    name: 'ivr-ai-realtime-failures'
    description: 'Azure OpenAI Realtime failures: calls are being moved to staff instead of the assistant.'
    severity: 1
    query: 'customEvents | where name == "ai.realtime_failure"'
    threshold: 3
    window: 'PT5M'
  }
  {
    name: 'ivr-twilio-failures'
    description: 'Twilio REST failures (transfers, recordings, SMS, calls).'
    severity: 2
    query: 'customEvents | where name == "twilio.failure"'
    threshold: 5
    window: 'PT15M'
  }
  {
    name: 'ivr-server-errors'
    description: 'Unexpected 5xx errors in the backend.'
    severity: 2
    query: 'exceptions'
    threshold: 10
    window: 'PT5M'
  }
  {
    name: 'ivr-audit-write-failures'
    description: 'Audit trail writes are failing (accountability gap).'
    severity: 1
    query: 'traces | where message has "Audit write failed"'
    threshold: 0
    window: 'PT15M'
  }
  {
    name: 'ivr-hms-failures'
    description: 'Hospital system (HMS) calls failing; callers are being offered staff instead of bookings.'
    severity: 2
    query: 'customEvents | where name == "tool.failure" and tostring(customDimensions.kind) in ("unavailable", "auth", "bad_response")'
    threshold: 5
    window: 'PT15M'
  }
]

resource alerts 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = [for rule in rules: {
  name: rule.name
  location: location
  properties: {
    displayName: rule.name
    description: rule.description
    severity: rule.severity
    enabled: true
    scopes: [
      appInsights.id
    ]
    evaluationFrequency: 'PT5M'
    windowSize: rule.window
    criteria: {
      allOf: [
        {
          query: rule.query
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: rule.threshold
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    actions: {
      actionGroups: [
        actionGroupId
      ]
    }
  }
}]
