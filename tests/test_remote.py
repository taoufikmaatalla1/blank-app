"""The app's database layer against the real TASOH Seller server (run locally on SQLite)."""

import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import httpx
import pandas as pd

from pilot import db, seed

ROOT = Path(__file__).resolve().parent.parent
SERVER = ROOT / "mcp-server"
TOKEN = "remote-test-token"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipUnless(shutil.which("node") and (SERVER / "node_modules").exists(),
                     "needs Node.js and npm install in mcp-server/")
class RemoteBackend(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port = _free_port()
        cls.tmp = tempfile.mkdtemp()
        env = {**os.environ, "MCP_TOKEN": TOKEN, "PORT": str(cls.port),
               "SQLITE_PATH": os.path.join(cls.tmp, "server.db")}
        env.pop("DB_HOST", None)
        env.pop("DB_NAME", None)
        cls.proc = subprocess.Popen(["node", "--no-warnings", "index.js"], cwd=SERVER, env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        url = f"http://127.0.0.1:{cls.port}"
        for _ in range(100):
            try:
                if httpx.get(url + "/health", timeout=1).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)
        cls.env = mock.patch.dict(os.environ, {"PILOT_REMOTE_URL": url, "PILOT_REMOTE_TOKEN": TOKEN,
                                               "NO_PROXY": "127.0.0.1,localhost"})
        cls.env.start()

    @classmethod
    def tearDownClass(cls):
        cls.env.stop()
        cls.proc.terminate()
        cls.proc.wait(5)

    def test_round_trip(self):
        db.init(force_seed=True)
        self.assertEqual(len(db.records("products")), 5)
        self.assertEqual(len(db.read("checklist")), 27)
        self.assertEqual(db.get_settings()["store_name"], "TASOH")
        db.save_settings({"language": "fr"})
        self.assertEqual(db.get_settings()["language"], "fr")

        products = db.read("products")
        self.assertTrue(pd.api.types.is_numeric_dtype(products["sale_price"]))
        pid = db.insert("products", {"name": "Felt tree", "sale_price": 12.99, "unknown_col": 1})
        db.update("products", pid, {"sale_price": 13.49})
        self.assertEqual(db.read("products").set_index("id").loc[pid, "sale_price"], 13.49)
        sid = db.insert("suppliers", {"product_id": pid, "name": "S", "status": "To contact"})
        db.delete("products", pid)
        self.assertNotIn(sid, db.read("suppliers")["id"].tolist())

        orders = db.read("orders")
        new = pd.DataFrame([{"id": None, "product_id": 1, "qty": 200, "unit_price_usd": 2.4,
                             "status": "Draft", "paid_gbp": float("nan")}])
        db.write("orders", pd.concat([orders, new]))
        self.assertEqual(len(db.records("orders")), 1)

        many = db.read_many(["products", "orders"])
        self.assertEqual(len(many["products"]), 5)
        self.assertEqual(len(many["orders"]), 1)

        db.set_secret("alibaba_tokens", {"access_token": "AT"})
        self.assertEqual(db.get_secret("alibaba_tokens")["access_token"], "AT")
        self.assertEqual(db.get_secret("missing", "dflt"), "dflt")
        self.assertTrue(db.add_event("alibaba", "3", "k1", "{}"))
        self.assertFalse(db.add_event("alibaba", "3", "k1", "{}"))
        self.assertEqual(len(db.events()), 1)

        snap = json.loads(json.dumps(db.snapshot(), default=str))
        db.init(force_seed=True)
        db.load_snapshot(snap)
        self.assertEqual(len(db.records("orders")), 1)
        self.assertEqual(db.get_settings()["language"], "fr")

    def test_pages_render_in_remote_mode(self):
        from streamlit.testing.v1 import AppTest
        db.init(force_seed=True)
        for view in ("dashboard", "quotes", "purchases", "products"):
            with self.subTest(view=view):
                at = AppTest.from_string(f"from pilot import db\nfrom pilot.views import {view}\n"
                                         f"db.init()\n{view}.render()\n", default_timeout=30).run()
                self.assertFalse(at.exception, f"{view}: {at.exception}")

    def test_wrong_token_is_reported(self):
        from pilot import remote
        with mock.patch.dict(os.environ, {"PILOT_REMOTE_TOKEN": "wrong"}):
            with self.assertRaises(remote.RemoteError) as e:
                db.get_settings()
        self.assertIn("token", str(e.exception))


class SchemaInSync(unittest.TestCase):
    def test_server_schema_matches_app(self):
        data = json.loads((SERVER / "schema.json").read_text())
        self.assertEqual(data["tables"], db.SCHEMA)
        self.assertEqual(data["supplier_statuses"], db.SUPPLIER_STATUSES)
        self.assertEqual(data["order_statuses"], db.ORDER_STATUSES)
        self.assertEqual(data["payment_methods"], db.PAYMENT_METHODS)
        self.assertEqual(data["default_settings"], seed.DEFAULT_SETTINGS)


if __name__ == "__main__":
    unittest.main()
