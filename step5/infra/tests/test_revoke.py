"""終了時の Lambda の単体テスト。AWS は呼ばない。python3 -m unittest discover -s tests"""
import importlib.util
import os
import pathlib
import sys
import types
import unittest
from unittest import mock

os.environ.update(USER_POOL_ID="p", PARAM_PREFIX="/gekko18", PROJECT_TAG="gekko18-poc", ZONE_ID="Z", PROXY_NAME="proxy.example.com")
with mock.patch.dict(sys.modules, {"boto3": types.SimpleNamespace(client=lambda _n: mock.MagicMock())}):
    spec = importlib.util.spec_from_file_location("revoke", pathlib.Path(__file__).parents[1] / "lambda/revoke/index.py")
    L = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(L)


def event(iid="i-1"):
    return {"detail": {"instance-id": iid, "state": "terminated"}}


class RevokeTest(unittest.TestCase):
    def setUp(self):
        L.ec2, L.ssm, L.idp, L.route53 = (mock.MagicMock() for _ in range(4))
        self.tags = [{"Key": "project", "Value": "gekko18-poc"}, {"Key": "Owner", "Value": "dev-a"}]
        L.ec2.describe_instances.return_value = {"Reservations": [{"Instances": [{"Tags": self.tags}]}]}
        L.idp.list_users.return_value = {"Users": [{"Username": "dev-a"}]}
        self.vms, self.proxies = [], [{"InstanceId": "i-proxy"}]

        def paginate(Filters):
            found = self.proxies if any(f["Name"] == "tag:gekko18-role" for f in Filters) else self.vms
            return [{"Reservations": [{"Instances": found}]}]
        L.ec2.get_paginator.return_value.paginate.side_effect = paginate

    def parked(self):
        c = L.route53.change_resource_record_sets.call_args.kwargs["ChangeBatch"]["Changes"][0]
        return c["ResourceRecordSet"]["ResourceRecords"][0]["Value"]

    def test_last_vm_revokes_and_stops_the_proxy(self):
        L.handler(event(), None)
        L.idp.admin_user_global_sign_out.assert_called_once()
        L.ec2.stop_instances.assert_called_once_with(InstanceIds=["i-proxy"])
        self.assertEqual(self.parked(), "192.0.2.1")

    def test_proxy_stays_while_another_vm_exists(self):
        self.vms = [{"InstanceId": "i-2"}]
        L.handler(event(), None)
        L.idp.admin_user_global_sign_out.assert_called_once()
        L.ec2.stop_instances.assert_not_called()
        L.route53.change_resource_record_sets.assert_not_called()

    def test_proxy_is_stopped_even_if_revoke_fails_and_the_event_is_retried(self):
        L.idp.admin_user_global_sign_out.side_effect = RuntimeError("x")
        with self.assertRaises(RuntimeError):
            L.handler(event(), None)
        L.ec2.stop_instances.assert_called_once()

    def test_revoke_runs_even_if_stop_fails(self):
        L.ec2.stop_instances.side_effect = RuntimeError("x")
        with self.assertRaises(RuntimeError):
            L.handler(event(), None)
        L.idp.admin_user_global_sign_out.assert_called_once()

    def test_already_stopped_proxy_is_still_parked(self):
        self.proxies = []
        L.handler(event(), None)
        L.ec2.stop_instances.assert_not_called()
        self.assertEqual(self.parked(), "192.0.2.1")

    def test_other_instances_are_ignored(self):
        self.tags[:] = [{"Key": "project", "Value": "gekko18-poc"}, {"Key": "gekko18-role", "Value": "proxy"}]
        self.assertIn("skipped", L.handler(event(), None))
        L.ec2.stop_instances.assert_not_called()
        L.idp.admin_user_global_sign_out.assert_not_called()


if __name__ == "__main__":
    unittest.main()
