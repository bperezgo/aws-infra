import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface MonitoringStackProps extends cdk.StackProps {
  projectName: string;
  /**
   * Grafana Cloud's AWS account + the external ID its CloudWatch data source
   * shows ("Grafana Assume Role"). Set → a read-only role Grafana assumes.
   * From -c grafanaAwsAccountId / grafanaExternalId (never committed).
   */
  grafana?: { awsAccountId: string; externalId: string };
}

/**
 * AWS-side plumbing for Grafana-first monitoring (grafana-ops-baseline). No
 * alarms live here — alert rules are defined in Grafana (observability/grafana/)
 * and read AWS signals through the CloudWatch data source.
 *
 * - ECS lifecycle log: every STOPPED task and every failed deployment in the
 *   cluster, kept 30 days. ECS itself forgets stopped tasks after ~1 hour.
 * - Grafana role (opt-in): read-only CloudWatch metrics + scoped log queries,
 *   assumable only by Grafana's account presenting our external ID.
 */
export class MonitoringStack extends cdk.Stack {
  public readonly lifecycleLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);

    const { projectName } = props;

    // Derived, not imported: NetworkStack names the cluster `<project>-cluster`
    // (pinned by test/monitoring-stack.test.ts). Importing it would add a
    // network-stack export that blocks future network changes.
    const clusterName = `${projectName}-cluster`;
    // Plain strings (env is always concrete here) so event patterns and policies
    // synthesize as readable literals rather than Fn::Join expressions.
    const { region, account } = this;
    const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/${clusterName}`;
    const serviceArnPrefix = `arn:aws:ecs:${region}:${account}:service/${clusterName}/`;
    const lifecycleGroupName = `/aws/events/${projectName}/ecs-lifecycle`;
    const logGroupArn = `arn:aws:logs:${region}:${account}:log-group:${lifecycleGroupName}:*`;

    this.lifecycleLogGroup = new logs.LogGroup(this, 'EcsLifecycle', {
      // /aws/events/ is the prefix EventBridge expects for log-group targets.
      logGroupName: lifecycleGroupName,
      retention: logs.RetentionDays.ONE_MONTH,
      // Logs are not a Guardrails stateful store; 30 days of events is disposable.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Let EventBridge write to the group with a native AWS::Logs::ResourcePolicy.
    // (targets.CloudWatchLogGroup would add a Lambda-backed custom resource + IAM
    // role per rule just to set this same policy.)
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

    // Task stops: carries stopCode (SpotInterruption / EssentialContainerExited /
    // TaskFailedToStart …), stoppedReason, and each container's exitCode + reason
    // (e.g. "OutOfMemoryError"). Grafana alerts split Spot from crashes on these.
    new events.Rule(this, 'TaskStopped', {
      description: `${projectName}: record stopped ECS tasks`,
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: { clusterArn: [clusterArn], lastStatus: ['STOPPED'] },
      },
      targets: [target],
    });

    // Deployment failures (incl. circuit-breaker rollbacks, which emit FAILED and
    // then a new IN_PROGRESS). These events carry the SERVICE arn, not the cluster
    // arn, in a filterable field — so filter by the cluster's service-arn prefix.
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

      // What the CloudWatch data source calls to list and read metrics. None of
      // these support resource-level scoping, so Resource is "*"; all are reads.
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

      // Log reads only on the ECS service groups (stdout, panics) and the
      // lifecycle group — not every log group in the account.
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
