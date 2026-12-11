import * as budgets from 'aws-cdk-lib/aws-budgets';
import { Construct } from 'constructs';
import { PROJECT_NAME, SelfhostConfig } from '../props';

export interface BudgetsConstructProps {
  readonly config: SelfhostConfig;
  readonly alertTopicArn: string;
}

export class BudgetsConstruct extends Construct {
  public readonly totalCostBudget: budgets.CfnBudget;
  public readonly egressUsageBudget: budgets.CfnBudget;
  public readonly bedrockMarketplaceBudget: budgets.CfnBudget;
  public readonly bedrockNativeBudget: budgets.CfnBudget;

  constructor(scope: Construct, id: string, props: BudgetsConstructProps) {
    super(scope, id);

    const { config, alertTopicArn } = props;
    const emailSubscriber: budgets.CfnBudget.SubscriberProperty = {
      subscriptionType: 'EMAIL',
      address: config.alertEmail,
    };
    const snsSubscriber: budgets.CfnBudget.SubscriberProperty = {
      subscriptionType: 'SNS',
      address: alertTopicArn,
    };

    // 1. Monthly total account cost budget (80% actual, 100% forecasted)
    this.totalCostBudget = new budgets.CfnBudget(this, 'MonthlyTotalCostBudget', {
      budget: {
        budgetName: `${PROJECT_NAME}-monthly-total-cost`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: config.monthlyCostBudgetUsd,
          unit: 'USD',
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 80,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [emailSubscriber, snsSubscriber],
        },
        {
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [emailSubscriber, snsSubscriber],
        },
      ],
    });

    // 2. Monthly internet data-transfer-out usage budget (70 GB and 90 GB of 100 GB free allowance)
    // Uses UsageTypeGroup internet egress groups rather than unprefixed DataTransfer-Out-Bytes.
    this.egressUsageBudget = new budgets.CfnBudget(this, 'MonthlyDataTransferOutBudget', {
      budget: {
        budgetName: `${PROJECT_NAME}-monthly-egress-gb`,
        budgetType: 'USAGE',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: 100,
          unit: 'GB',
        },
        costFilters: {
          UsageTypeGroup: [
            'EC2: Data Transfer - Internet (Out)',
            'S3: Data Transfer - Internet (Out)',
          ],
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 70,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [emailSubscriber, snsSubscriber],
        },
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 90,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [emailSubscriber, snsSubscriber],
        },
      ],
    });

    const aiNotifications: budgets.CfnBudget.NotificationWithSubscribersProperty[] = [
      {
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold: 50,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [emailSubscriber, snsSubscriber],
      },
      {
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold: 80,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [emailSubscriber, snsSubscriber],
      },
      {
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold: 100,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [emailSubscriber, snsSubscriber],
      },
      {
        notification: {
          notificationType: 'FORECASTED',
          comparisonOperator: 'GREATER_THAN',
          threshold: 100,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [emailSubscriber, snsSubscriber],
      },
    ];

    // 3a. AWS Marketplace cost budget capturing third-party Bedrock models (e.g. Anthropic Claude).
    // Kept separate from Service: Amazon Bedrock because AWS Budgets ANDs distinct costFilter keys.
    this.bedrockMarketplaceBudget = new budgets.CfnBudget(this, 'MonthlyBedrockMarketplaceBudget', {
      budget: {
        budgetName: `${PROJECT_NAME}-monthly-bedrock-marketplace-cost`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: config.monthlyBedrockBudgetUsd,
          unit: 'USD',
        },
        costFilters: {
          BillingEntity: ['AWS Marketplace'],
        },
      },
      notificationsWithSubscribers: aiNotifications,
    });

    // 3b. Native Amazon Bedrock service cost budget (complements Marketplace budget and AWS AI Cost Budget).
    this.bedrockNativeBudget = new budgets.CfnBudget(this, 'MonthlyBedrockNativeBudget', {
      budget: {
        budgetName: `${PROJECT_NAME}-monthly-bedrock-native-cost`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: config.monthlyBedrockBudgetUsd,
          unit: 'USD',
        },
        costFilters: {
          Service: ['Amazon Bedrock'],
        },
      },
      notificationsWithSubscribers: aiNotifications,
    });
  }
}
