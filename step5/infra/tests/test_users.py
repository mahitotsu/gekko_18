"""登録用の Lambda の単体テスト。AWS は呼ばず、状態を持つ偽物で代える。python3 -m unittest discover -s tests"""
import importlib.util
import json
import os
import pathlib
import sys
import types
import unittest
from unittest import mock


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


os.environ.update(
    PROJECT_TAG="gekko18-poc", PARAM_PREFIX="/g", USER_POOL_ID="p", FILE_SYSTEM_ID="fs", VM_POLICY_ARN="arn:policy",
    ROLE_PATH="/gekko18/vm/", NAME_PREFIX="gekko18-vm", VM_ZONE_ID="Z", VM_ZONE_NAME="vm.internal", DOMAIN="site.example.com",
    BRANDING_ID="b", SCOPES="openid gateway/invoke", ACCESS_TOKEN_MINUTES="60", IP_FIRST="10.18.1.11", IP_LAST="10.18.1.13")
EXC = types.ModuleType("botocore.exceptions")
EXC.ClientError = ClientError
with mock.patch.dict(sys.modules, {"boto3": types.SimpleNamespace(client=lambda _n: mock.MagicMock()),
                                   "botocore": types.ModuleType("botocore"), "botocore.exceptions": EXC}):
    spec = importlib.util.spec_from_file_location("users", pathlib.Path(__file__).parents[1] / "lambda/users/index.py")
    L = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(L)


class Aws:
    """要る API だけの偽物。どのサービスのクライアントとしても使う。"""

    def __init__(self):
        self.params, self.cognito, self.clients, self.aps = {}, {}, {}, {}
        self.roles, self.profiles, self.dns, self.vms = {}, {}, {}, {}
        self.branded, self.terminated, self.n = set(), [], 0
        self.fail = None  # この名前の API を 1 回だけ失敗させる

    def __getattribute__(self, name):
        if not name.startswith("_") and name == object.__getattribute__(self, "fail"):
            self.fail = None
            raise ClientError("ServiceUnavailable")
        return object.__getattribute__(self, name)

    def _id(self, p):
        self.n += 1
        return f"{p}-{self.n}"

    def _pop(self, d, k, code):
        if k not in d:
            raise ClientError(code)
        return d.pop(k)

    def get_paginator(self, op):
        return types.SimpleNamespace(paginate=lambda **kw: [getattr(self, "_" + op)(**kw)])

    # SSM
    def get_parameter(self, Name):
        if Name not in self.params:
            raise ClientError("ParameterNotFound")
        return {"Parameter": {"Value": self.params[Name]}}

    def put_parameter(self, Name, Value, Type, Overwrite):
        if Name in self.params and not Overwrite:
            raise ClientError("ParameterAlreadyExists")
        self.params[Name] = Value

    def delete_parameter(self, Name):
        self._pop(self.params, Name, "ParameterNotFound")

    def _get_parameters_by_path(self, Path, Recursive):
        return {"Parameters": [{"Name": k, "Value": v} for k, v in self.params.items() if k.startswith(Path + "/")]}

    # Cognito
    def admin_get_user(self, UserPoolId, Username):
        if Username not in self.cognito:
            raise ClientError("UserNotFoundException")
        u = self.cognito[Username]
        return {"UserAttributes": [{"Name": "sub", "Value": u["sub"]}], "UserStatus": u["status"]}

    def admin_create_user(self, UserPoolId, Username, MessageAction):
        self.cognito[Username] = {"sub": self._id("sub"), "status": "FORCE_CHANGE_PASSWORD", "enabled": True}

    def admin_enable_user(self, UserPoolId, Username):
        self.cognito[Username]["enabled"] = True

    def admin_disable_user(self, UserPoolId, Username):
        if Username not in self.cognito:
            raise ClientError("UserNotFoundException")
        self.cognito[Username]["enabled"] = False
        return {}

    def admin_user_global_sign_out(self, UserPoolId, Username):
        self.cognito[Username]["signed_out"] = True

    def _list_user_pool_clients(self, UserPoolId):
        return {"UserPoolClients": [{"ClientId": k, "ClientName": v["ClientName"]} for k, v in self.clients.items()]}

    def create_user_pool_client(self, **kw):
        cid = self._id("client")
        self.clients[cid] = kw
        return {"UserPoolClient": {"ClientId": cid}}

    def delete_user_pool_client(self, UserPoolId, ClientId):
        del self.clients[ClientId]

    def associate_managed_login_branding(self, UserPoolId, ClientId, ManagedLoginBrandingId):
        self.branded.add(ClientId)

    # EFS
    def _describe_access_points(self, FileSystemId):
        return {"AccessPoints": list(self.aps.values())}

    def create_access_point(self, **kw):
        i = self._id("fsap")
        self.aps[i] = {"AccessPointId": i, "AccessPointArn": f"arn:{i}", "LifeCycleState": "available", **kw}
        return self.aps[i]

    def delete_access_point(self, AccessPointId):
        del self.aps[AccessPointId]

    # IAM
    def get_role(self, RoleName):
        if RoleName not in self.roles:
            raise ClientError("NoSuchEntity")
        return self.roles[RoleName]

    def create_role(self, RoleName, Tags, **kw):
        self.roles[RoleName] = {"tags": {t["Key"]: t["Value"] for t in Tags}, "policies": set(), **kw}

    def tag_role(self, RoleName, Tags):
        self.roles[RoleName]["tags"].update({t["Key"]: t["Value"] for t in Tags})

    def attach_role_policy(self, RoleName, PolicyArn):
        self.roles[RoleName]["policies"].add(PolicyArn)

    def detach_role_policy(self, RoleName, PolicyArn):
        if RoleName not in self.roles or PolicyArn not in self.roles[RoleName]["policies"]:
            raise ClientError("NoSuchEntity")
        self.roles[RoleName]["policies"].remove(PolicyArn)

    def delete_role(self, RoleName):
        self._pop(self.roles, RoleName, "NoSuchEntity")

    def get_instance_profile(self, InstanceProfileName):
        if InstanceProfileName not in self.profiles:
            raise ClientError("NoSuchEntity")
        return {"InstanceProfile": {"Roles": list(self.profiles[InstanceProfileName])}}

    def create_instance_profile(self, InstanceProfileName, Path, Tags):
        self.profiles[InstanceProfileName] = []
        return {"InstanceProfile": {"Roles": []}}

    def add_role_to_instance_profile(self, InstanceProfileName, RoleName):
        self.profiles[InstanceProfileName].append(RoleName)

    def remove_role_from_instance_profile(self, InstanceProfileName, RoleName):
        if RoleName not in self.profiles.get(InstanceProfileName, []):
            raise ClientError("NoSuchEntity")
        self.profiles[InstanceProfileName].remove(RoleName)

    def delete_instance_profile(self, InstanceProfileName):
        self._pop(self.profiles, InstanceProfileName, "NoSuchEntity")

    # Route 53 と EC2
    def change_resource_record_sets(self, HostedZoneId, ChangeBatch):
        c = ChangeBatch["Changes"][0]
        r = c["ResourceRecordSet"]
        if c["Action"] == "DELETE":
            self._pop(self.dns, r["Name"], "InvalidChangeBatch")
        else:
            self.dns[r["Name"]] = r["ResourceRecords"][0]["Value"]
        return {}

    def _describe_instances(self, Filters):
        owner = next(f["Values"][0] for f in Filters if f["Name"] == "tag:Owner")
        return {"Reservations": [{"Instances": [{"InstanceId": i} for i, u in self.vms.items() if u == owner]}]}

    def terminate_instances(self, InstanceIds):
        self.terminated += InstanceIds


STEPS = ["admin_create_user", "put_parameter", "create_access_point", "create_role", "attach_role_policy", "create_instance_profile",
         "add_role_to_instance_profile", "create_user_pool_client", "associate_managed_login_branding",
         "change_resource_record_sets", "admin_enable_user"]
UNDO = ["admin_disable_user", "admin_user_global_sign_out", "delete_parameter", "terminate_instances",
        "remove_role_from_instance_profile", "delete_instance_profile", "detach_role_policy", "delete_role",
        "delete_access_point", "delete_user_pool_client", "change_resource_record_sets"]


class UsersTest(unittest.TestCase):
    def setUp(self):
        self.a = Aws()
        for n in ("iam", "efs", "idp", "ssm", "ec2", "route53"):
            setattr(L, n, self.a)

    def call(self, action, user=None, **kw):
        return L.handler({"action": action, "user": user, **kw}, None)

    def counts(self):
        a = self.a
        return [len(x) for x in (a.cognito, a.clients, a.aps, a.roles, a.profiles, a.dns)]

    def conf(self, user):
        return json.loads(self.a.params[f"/g/users/{user}/config"])

    def test_add_makes_everything_for_the_user(self):
        r = self.call("add", "dev-c")
        self.assertTrue(r["ok"] and r["needs_password"])
        self.assertEqual(self.counts(), [1] * 6)
        c, role = self.conf("dev-c"), self.a.roles["gekko18-vm-dev-c"]
        self.assertEqual(role["PermissionsBoundary"], "arn:policy")
        self.assertEqual((role["Path"], role["policies"]), ("/gekko18/vm/", {"arn:policy"}))
        self.assertEqual(role["tags"]["gekko-user"], "dev-c")
        self.assertEqual(role["tags"]["gekko-ap"], self.a.aps[c["efs_ap_id"]]["AccessPointArn"])
        self.assertEqual(self.a.aps[c["efs_ap_id"]]["RootDirectory"]["Path"], "/users/dev-c")
        self.assertEqual(self.a.dns, {"dev-c.vm.internal": "10.18.1.11"})
        self.assertEqual(self.a.clients[c["client_id"]]["CallbackURLs"], ["https://dev-c.site.example.com/_auth/callback"])
        self.assertEqual(self.a.branded, {c["client_id"]})

    def test_adding_again_changes_nothing(self):
        self.call("add", "dev-c")
        first = self.conf("dev-c")
        self.call("add", "dev-c")
        self.assertEqual(self.conf("dev-c"), first)
        self.assertEqual(self.counts(), [1] * 6)

    def test_add_recovers_from_a_failure_at_any_step(self):
        for step in STEPS:
            with self.subTest(step):
                self.setUp()
                self.a.fail = step
                with self.assertRaises(ClientError):
                    self.call("add", "dev-c")
                self.assertTrue(self.call("add", "dev-c")["ok"])
                self.assertEqual(self.counts(), [1] * 6)
                self.assertEqual(sum(k.startswith("/g/ips/") for k in self.a.params), 1)

    def test_remove_recovers_from_a_failure_at_any_step(self):
        for step in UNDO:
            with self.subTest(step):
                self.setUp()
                self.call("add", "dev-c")
                self.a.vms = {"i-1": "dev-c"}
                self.a.fail = step
                with self.assertRaises(ClientError):
                    self.call("remove", "dev-c")
                self.assertTrue(self.call("remove", "dev-c")["ok"])
                self.assertEqual(self.counts(), [1, 0, 0, 0, 0, 0])
                self.assertEqual(list(self.a.params), ["/g/users/dev-c/owner-sub"])

    def test_users_get_different_ips_and_a_lost_race_takes_the_next(self):
        self.call("add", "dev-a")
        real = L._params
        with mock.patch.object(L, "_params", lambda p: {} if p == "/g/ips" else real(p)):  # 一覧が古いまま取り合う
            self.call("add", "dev-b")
        self.assertEqual([self.conf(u)["private_ip"] for u in ("dev-a", "dev-b")], ["10.18.1.11", "10.18.1.12"])

    def test_no_free_ip_is_refused(self):
        for u in ("dev-a", "dev-b", "dev-c"):
            self.call("add", u)
        self.assertFalse(self.call("add", "dev-d")["ok"])

    def test_remove_ends_access_only_for_that_user(self):
        for u in ("dev-a", "dev-c"):
            self.call("add", u)
        self.a.vms = {"i-a": "dev-a", "i-c": "dev-c"}
        self.call("remove", "dev-c")
        self.assertEqual(self.a.terminated, ["i-c"])
        self.assertFalse(self.a.cognito["dev-c"]["enabled"])
        self.assertTrue(self.a.cognito["dev-a"]["enabled"])
        self.assertEqual(self.counts(), [2, 1, 1, 1, 1, 1])
        self.assertEqual([u["registered"] for u in self.call("list")["users"]], [True, False])

    def test_adding_back_returns_to_the_same_person(self):
        self.call("add", "dev-c")
        sub = self.a.params["/g/users/dev-c/owner-sub"]
        self.call("remove", "dev-c")
        self.assertTrue(self.call("add", "dev-c")["ok"])
        self.assertEqual(self.a.params["/g/users/dev-c/owner-sub"], sub)
        self.assertTrue(self.a.cognito["dev-c"]["enabled"])

    def test_another_person_cannot_take_a_used_name(self):
        self.call("add", "dev-c")
        self.call("remove", "dev-c")
        del self.a.cognito["dev-c"]
        self.assertFalse(self.call("add", "dev-c")["ok"])
        self.assertNotIn("dev-c", self.a.cognito)
        self.a.admin_create_user("p", "dev-c", "SUPPRESS")  # 登録用の Lambda の外で作り直しても、通さない
        self.assertFalse(self.call("add", "dev-c")["ok"])
        self.assertEqual(self.a.roles, {})

    def test_bad_input_is_refused(self):
        for user in (None, "", "a", "Dev", "1dev", "dev-", "../dev-a", "dev_a", "dev.a", "dev-a\n", "a" * 32):
            self.assertFalse(self.call("add", user)["ok"], user)
            self.assertFalse(self.call("remove", user)["ok"], user)
        for minutes in (1, 0, True, "5", 1.5, 1441):
            self.assertFalse(self.call("add", "dev-c", idle_minutes=minutes)["ok"], minutes)
        self.assertFalse(self.call("remove", "dev-c")["ok"])
        self.assertFalse(self.call("drop", "dev-c")["ok"])
        self.assertEqual(self.a.params, {})

    def test_names_used_by_the_os_are_refused(self):
        for user in ("root", "nginx", "tokenproxy", "ssm-user", "wheel"):
            self.assertFalse(self.call("add", user)["ok"], user)
        self.assertEqual((self.a.params, self.a.cognito), ({}, {}))

    def test_idle_minutes_is_an_override_that_can_be_dropped(self):
        self.call("add", "dev-c", idle_minutes=2)
        self.assertEqual(self.conf("dev-c")["idle_timeout_seconds"], 120)
        self.call("add", "dev-c")
        self.assertNotIn("idle_timeout_seconds", self.conf("dev-c"))


if __name__ == "__main__":
    unittest.main()
