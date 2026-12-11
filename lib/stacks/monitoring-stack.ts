import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface MonitoringStackProps extends cdk.StackProps {
  projectName: string;
  /** Set → a read-only role Grafana Cloud's CloudWatch data source assumes. */
  grafana?: { awsAccountId: string; externalId: string };
}

/** No alarms here: alert rules live in Grafana (observability/grafana/). */
export class MonitoringStack extends cdk.Stack {
  public readonly lifecycleLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);

    const { projectName } = props;

    // Derived, not imported: a network-stack export would block future network changes.
    const clusterName = `${projectName}-cluster`;
    const { region, account } = this;
    const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/${clusterName}`;
    const serviceArnPrefix = `arn:aws:ecs:${region}:${account}:service/${clusterName}/`;
    const lifecycleGroupName = `/aws/events/${projectName}/ecs-lifecycle`;
    const logGroupArn = `arn:aws:logs:${region}:${account}:log-group:${lifecycleGroupName}:*`;

    this.lifecycleLogGroup = new logs.LogGroup(this, 'EcsLifecycle', {
      // EventBridge expects the /aws/events/ prefix for log-group targets.
      logGroupName: lifecycleGroupName,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // targets.CloudWatchLogGroup would add a Lambda custom resource per rule for this same policy.
    this.lifecycleLogGroup.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [
          new iam.ServicePrincipal('events.amazonaws.com'),
          new iam.ServicePrincipal('delivery.logs.amazonaws.com'),
        ],
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [logGroupArn],
      }),
    );
    // EventBridge wants the group ARN without the trailing ":*".
    const target: events.IRuleTarget = { bind: () => ({ arn: logGroupArn.replace(/:\*$/, '') }) };

    new events.Rule(this, 'TaskStopped', {
      description: `${projectName}: record stopped ECS tasks`,
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: { clusterArn: [clusterArn], lastStatus: ['STOPPED'] },
      },
      targets: [target],
    });

    // Deployment events carry the service ARN, not the cluster's, so match by prefix.
    new events.Rule(this, 'DeploymentFailed', {
      description: `${projectName}: record failed ECS deployments`,
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Deployment State Change'],
        detail: { eventName: ['SERVICE_DEPLOYMENT_FAILED'] },
        resources: events.Match.prefix(serviceArnPrefix),
      },
      targets: [target],
    });

    if (props.grafana) {
      const role = new iam.Role(this, 'GrafanaReadRole', {
        roleName: `${projectName}-grafana-read`,
        description: 'Grafana Cloud CloudWatch data source: read-only metrics and scoped log queries',
        assumedBy: new iam.AccountPrincipal(props.grafana.awsAccountId),
        externalIds: [props.grafana.externalId],
        maxSessionDuration: cdk.Duration.hours(1),
      });

      // None of these support resource-level scoping; all are reads.
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'MetricsRead',
          actions: [
            'cloudwatch:GetMetricData',
            'cloudwatch:GetMetricStatistics',
            'cloudwatch:ListMetrics',
            'cloudwatch:DescribeAlarmsForMetric',
            'tag:GetResources',
            'ec2:DescribeRegions',
            'logs:DescribeLogGroups',
            'logs:GetQueryResults',
            'logs:StopQuery',
          ],
          resources: ['*'],
        }),
      );

      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'LogsRead',
          actions: ['logs:StartQuery', 'logs:GetLogEvents', 'logs:FilterLogEvents', 'logs:GetLogGroupFields'],
          resources: [`arn:aws:logs:${region}:${account}:log-group:/ecs/*`, logGroupArn],
        }),
      );

      new cdk.CfnOutput(this, 'GrafanaRoleArn', {
        value: role.roleArn,
        description: 'Paste into the Grafana CloudWatch data source (Assume Role ARN)',
      });
    }

    new cdk.CfnOutput(this, 'EcsLifecycleLogGroup', { value: this.lifecycleLogGroup.logGroupName });
  }
}
