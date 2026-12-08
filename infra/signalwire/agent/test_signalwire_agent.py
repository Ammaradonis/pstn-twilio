"""Unit tests for the host agent's allowlist and parsers. Run: python -m unittest -v"""

import tempfile
import time
import unittest
from pathlib import Path

import signalwire_agent as agent

DOMAIN = "sip-signalwire.bestsoftphone.site"
UUID = "0f8d6c2e-3b7a-4c1d-9e2f-5a6b7c8d9e0f"


class CommandAllowlist(unittest.TestCase):
    def test_hangup_by_uuid_only(self):
        self.assertEqual(agent.esl_command_for("hangup", {"uuid": UUID, "cause": "NORMAL_CLEARING"}, DOMAIN), [f"uuid_kill {UUID} NORMAL_CLEARING"])
        for bad in ["all", f"{UUID} ; shutdown", "", "../x", UUID.upper() + "x"]:
            with self.assertRaises(ValueError):
                agent.esl_command_for("hangup", {"uuid": bad}, DOMAIN)
        with self.assertRaises(ValueError):
            agent.esl_command_for("hangup", {"uuid": UUID, "cause": "MANAGER_REQUEST\nshutdown"}, DOMAIN)

    def test_flush_only_signalwire_users_on_this_domain(self):
        user = "sw_ABCDEFGHIJKLMNOPQRST"
        self.assertEqual(
            agent.esl_command_for("flush_registration", {"usernames": [user], "domain": DOMAIN}, DOMAIN),
            [f"sofia profile signalwire_browser flush_inbound_reg {user}@{DOMAIN} reboot"],
        )
        with self.assertRaises(ValueError):
            agent.esl_command_for("flush_registration", {"usernames": ["sp_BULKVSUSER"], "domain": DOMAIN}, DOMAIN)
        with self.assertRaises(ValueError):
            agent.esl_command_for("flush_registration", {"usernames": [user], "domain": "softphone.internal"}, DOMAIN)
        with self.assertRaises(ValueError):
            agent.esl_command_for("flush_registration", {"usernames": [], "domain": DOMAIN}, DOMAIN)

    def test_unknown_kinds_are_refused(self):
        for kind in ["originate", "api", "reloadxml", "shutdown", ""]:
            with self.assertRaises(ValueError):
                agent.esl_command_for(kind, {}, DOMAIN)

    def test_esl_refuses_multiline(self):
        esl = agent.Esl("127.0.0.1", 1, "x" * 24)
        with self.assertRaises(agent.EslError):
            esl.api("status\n\napi shutdown")

    def test_already_gone_counts_as_hung_up(self):
        self.assertTrue(agent.command_succeeded("hangup", "-ERR No such channel!"))
        self.assertFalse(agent.command_succeeded("flush_registration", "-ERR Invalid profile"))


class Parsers(unittest.TestCase):
    def test_gateways_expose_no_credentials(self):
        xml = """<gateways>
          <gateway><name>sw_main</name><username>secretuser</username><password>yes</password>
            <state>REGED</state><status>UP</status><ping>0.042</ping></gateway>
          <gateway><name>bulkvs</name><state>NOREG</state><status>UP</status></gateway>
        </gateways>"""
        gateways = agent.parse_gateways(xml)
        self.assertEqual(gateways, [{"name": "sw_main", "state": "REGED", "status": "UP", "pingMs": 42.0}])
        self.assertNotIn("secretuser", repr(gateways))

    def test_profiles_only_signalwire(self):
        xml = """<profiles>
          <profile><name>signalwire_browser</name><type>profile</type><data>x</data><state>RUNNING (0)</state></profile>
          <profile><name>sw_main</name><type>gateway</type><state>REGED</state></profile>
          <profile><name>internal</name><type>profile</type><state>RUNNING (0)</state></profile>
        </profiles>"""
        self.assertEqual(agent.parse_profiles(xml), [{"name": "signalwire_browser", "state": "RUNNING (0)"}])
        self.assertEqual(agent.parse_profiles("not xml"), [])

    def test_counts(self):
        self.assertEqual(agent.parse_count("\n3 total.\n"), 3)
        self.assertEqual(agent.parse_count("garbage"), 0)

    def test_esl_headers(self):
        self.assertEqual(agent.parse_esl_headers("Content-Type: api/response\nContent-Length: 12"), {"Content-Type": "api/response", "Content-Length": "12"})


class FakeApi:
    def __init__(self, status):
        self.status = status
        self.posted = []

    def request(self, method, path, body=None, raw=None):
        self.posted.append((method, path, raw))
        return self.status, None


class Redelivery(unittest.TestCase):
    def make(self, directory, name, age):
        path = Path(directory) / name
        path.write_text('{"variables":{}}')
        stamp = time.time() - age
        import os

        os.utime(path, (stamp, stamp))
        return path

    def test_delivered_records_are_removed(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.make(d, "a.cdr.json", 120)
            counts = agent.redeliver_cdrs(FakeApi(200), Path(d))
            self.assertEqual(counts["delivered"], 1)
            self.assertFalse(p.exists())

    def test_rejected_records_are_set_aside_and_fresh_ones_wait(self):
        with tempfile.TemporaryDirectory() as d:
            self.make(d, "bad.cdr.json", 120)
            fresh = self.make(d, "fresh.cdr.json", 5)
            counts = agent.redeliver_cdrs(FakeApi(400), Path(d))
            self.assertEqual(counts["rejected"], 1)
            self.assertTrue((Path(d) / "rejected" / "bad.cdr.json").exists())
            self.assertTrue(fresh.exists())

    def test_api_down_keeps_everything_and_stops(self):
        with tempfile.TemporaryDirectory() as d:
            a = self.make(d, "a.cdr.json", 300)
            b = self.make(d, "b.cdr.json", 200)
            api = FakeApi(503)
            counts = agent.redeliver_cdrs(api, Path(d))
            self.assertEqual(counts["kept"], 1)
            self.assertEqual(len(api.posted), 1)
            self.assertTrue(a.exists() and b.exists())

    def test_records_older_than_retention_expire(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.make(d, "old.cdr.json", 31 * 86400)
            counts = agent.redeliver_cdrs(FakeApi(503), Path(d))
            self.assertEqual(counts["expired"], 1)
            self.assertFalse(p.exists())


class ApiClient(unittest.TestCase):
    def test_refuses_plain_http_and_paths(self):
        for bad in ["http://signalwire-api.bestsoftphone.site", "https://x.site/api", "ftp://x"]:
            with self.assertRaises(SystemExit):
                agent.Api(bad, "s" * 32)


if __name__ == "__main__":
    unittest.main()
