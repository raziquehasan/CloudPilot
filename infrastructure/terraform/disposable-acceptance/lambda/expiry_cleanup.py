"""Expiry enforcer for CloudPilot disposable acceptance resources.

Triggered hourly by EventBridge. Terminates every EC2 instance
tagged Project=CloudPilotDisposable whose ExpiresAt timestamp is in
the past. The IAM role only permits Describe/Terminate on instances
carrying that exact Project tag, so production instances (which are
not tagged Project=CloudPilotDisposable) can never be matched.
"""
import datetime
import os

import boto3


def handler(event, context):
    ec2 = boto3.client("ec2")
    expires_tag = os.environ["EXPIRES_TAG"]
    project_tag = os.environ["PROJECT_TAG"]
    project_value = os.environ["PROJECT_VALUE"]

    now = datetime.datetime.now(datetime.timezone.utc)
    terminated = []
    paginator = ec2.get_paginator("describe_instances")
    for page in paginator.paginate(
            Filters=[{"Name": f"tag:{project_tag}", "Values": [project_value]}]):
        for reservation in page["Reservations"]:
            for instance in reservation["Instances"]:
                if instance["State"]["Name"] == "terminated":
                    continue
                tags = {t["Key"]: t["Value"] for t in instance.get("Tags", [])}
                expires = tags.get(expires_tag)
                if not expires:
                    continue
                try:
                    deadline = datetime.datetime.fromisoformat(
                        expires.replace("Z", "+00:00"))
                except ValueError:
                    continue
                if deadline <= now:
                    ec2.terminate_instances(InstanceIds=[instance["InstanceId"]])
                    terminated.append(instance["InstanceId"])
    return {"terminated": terminated, "checked_at": now.isoformat()}
