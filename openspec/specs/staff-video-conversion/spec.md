# staff-video-conversion Specification

## Purpose

Converts the videos staff send and the videos in the media library outside the whatsapp-agent task,
in an isolated function that costs nothing when idle, and switches videos on for the agent and the
console.

## Requirements

### Requirement: A converter function runs the release's converter image
With staff media and staff video on, the marketing stack SHALL define one Lambda function using the
`video-converter` ECR image at the `whatsappAgent` tag, on x86_64, outside the VPC.

#### Scenario: Function from the release image
- **WHEN** the marketing stack is synthesized with default context
- **THEN** it has exactly one `AWS::Lambda::Function` with `PackageType: Image`, `Architectures: ["x86_64"]` and no `VpcConfig`
- **AND** its image URI points at the `video-converter` repo with the tag from `image-tags.json` `whatsappAgent`

### Requirement: The function is sized for one 200 MB, 3-minute video
The function SHALL have 3008 MB of memory, 1024 MB of ephemeral storage, a 360-second timeout and no
reserved concurrency while the account's Lambda limit is 50. Its log group SHALL keep logs for one week.

#### Scenario: Sizing
- **WHEN** the marketing stack is synthesized with default context
- **THEN** the function has `MemorySize: 3008`, `EphemeralStorage.Size: 1024`, `Timeout: 360` and no `ReservedConcurrentExecutions`
- **AND** its log group has `RetentionInDays: 7`

### Requirement: The function reads uploads and writes only converted output
The function's role SHALL be able to get `uploads/*`, list the bucket only for `uploads/*`, and put
`outbound/*` and `library/*`. It SHALL NOT delete objects, nor get `outbound/*` or `library/*`.

#### Scenario: Function grants
- **WHEN** the marketing stack is synthesized with default context
- **THEN** the function role allows `s3:GetObject` on `<bucket-arn>/uploads/*` and `s3:PutObject` on `<bucket-arn>/outbound/*` and `<bucket-arn>/library/*`
- **AND** allows `s3:ListBucket` on `<bucket-arn>` with `s3:prefix` limited to `uploads/*`
- **AND** allows no `s3:DeleteObject` and no `s3:` action on `*` or `<bucket-arn>/*`

#### Scenario: Function is told the bucket
- **WHEN** the marketing stack is synthesized with default context
- **THEN** the function's environment has `MEDIA_S3_BUCKET` (the media bucket's name) and `MEDIA_S3_REGION` (the stack's region)

### Requirement: Only the agent invokes the function
The whatsapp-agent task role SHALL be allowed `lambda:InvokeFunction` on the converter function's
ARN only. The function SHALL have no resource policy and no function URL.

#### Scenario: Invoke grant
- **WHEN** the marketing stack is synthesized with default context
- **THEN** the agent task role allows `lambda:InvokeFunction` on the function's ARN and on no other resource
- **AND** the template has no `AWS::Lambda::Permission` and no `AWS::Lambda::Url`

### Requirement: Services are told videos are on
With staff video on, the agent container SHALL receive `MEDIA_CONVERTER=lambda` and
`MEDIA_CONVERTER_FUNCTION` (the function name). Neither the agent nor console-api SHALL receive
`MEDIA_VIDEO`.

#### Scenario: Agent env with video on
- **WHEN** the marketing stack is synthesized with default context
- **THEN** the `app` container has `MEDIA_CONVERTER` = `lambda` and `MEDIA_CONVERTER_FUNCTION` set to the function's name
- **AND** it has no `MEDIA_VIDEO`, `MEDIA_FFMPEG`, `MEDIA_FFPROBE` or `MEDIA_CONVERT_CONCURRENCY`

#### Scenario: Console env with video on
- **WHEN** the console stack is synthesized with default context
- **THEN** the `app` container has no `MEDIA_VIDEO`

### Requirement: Turning videos on does not resize the agent
The whatsapp-agent task SHALL keep 256 CPU units and 1024 MiB for the task, whether staff video is on
or off.

#### Scenario: Agent task size unchanged
- **WHEN** the marketing stack is synthesized with default context and with `-c staffVideo=off`
- **THEN** the whatsapp-agent task definition has `Cpu: "256"` and `Memory: "1024"` both times

### Requirement: Staff video can be switched off
The context flag `staffVideo=off` SHALL remove the function, its role and log group, the invoke
grant and the `MEDIA_CONVERTER*` env. Both services SHALL then get `MEDIA_VIDEO=off`. `staffMedia=off`
SHALL imply staff video off.

#### Scenario: Video off
- **WHEN** the marketing and console stacks are synthesized with `-c staffVideo=off`
- **THEN** the marketing stack has no `AWS::Lambda::Function` and the agent role has no `lambda:` action
- **AND** both `app` containers have `MEDIA_VIDEO` = `off` and the agent has no `MEDIA_CONVERTER`

#### Scenario: Media off implies video off
- **WHEN** the marketing stack is synthesized with `-c staffMedia=off`
- **THEN** it has no `AWS::Lambda::Function` and no `MEDIA_*` env on the agent

### Requirement: The release can push the converter image
The ECR stack SHALL have a `video-converter` repository with immutable tags and a retained removal
policy. The marketing-app push role SHALL be able to push to it.

#### Scenario: Repo and push grant
- **WHEN** the ECR and CI stacks are synthesized
- **THEN** a repository named `video-converter` exists with `ImageTagMutability: IMMUTABLE` and `DeletionPolicy: Retain`
- **AND** the marketing push role's ECR push statement includes the `video-converter` repository ARN

### Requirement: Lambda can pull the converter image regardless of video flags
The ECR stack SHALL own the `video-converter` repository policy that lets Lambda pull the image,
scoped to this account's functions. The marketing stack SHALL NOT add to that policy, so deploying
`-ecr` with any `staffVideo`/`staffMedia` value produces the same template.

#### Scenario: Pull policy owned by the ECR stack
- **WHEN** the ECR stack is synthesized, alone or with the marketing stack under default context or `-c staffVideo=off`
- **THEN** the `video-converter` repository policy has exactly one statement allowing `lambda.amazonaws.com` to pull
- **AND** that statement has a `StringLike` `aws:sourceArn` condition on this account's Lambda functions

### Requirement: Failed videos raise an alert
The `ops-staff-media-failing` alert rule SHALL also count failed staff video sends and failed library
video preparations in the agent's log group.

#### Scenario: Rule covers videos
- **WHEN** `scripts/grafana-alerts.sh --validate` runs
- **THEN** it passes, and the `ops-staff-media-failing` query also filters the messages "a staff video was not sent" and "a library video was not prepared"
