from unittest import TestCase
from unittest.mock import patch
from icon import public_ip, image, LIMIT
import socket


class Icons(TestCase):
    @patch("icon.socket.getaddrinfo")
    def test_no_private_destinations(self, lookup):
        for addr in (
            "127.0.0.1",
            "169.254.169.254",
            "192.168.0.1",
            "10.1.1.1",
            "0.0.0.0",
            "100.64.0.1",
            "224.0.0.1",
            "172.16.3.2",
        ):
            lookup.return_value = [
                (socket.AF_INET, socket.SOCK_STREAM, 0, "", (addr, 443))
            ]
            with self.assertRaises(ValueError):
                public_ip("a.example")

    @patch("icon.PublicHTTPS")
    def test_redirect_revalidates_destination(self, conn):
        r = conn.return_value.getresponse.return_value.__enter__.return_value
        r.status = 302
        r.getheader.return_value = "http://invalid.example/"
        with self.assertRaises(ValueError):
            image("https://test.example/")
        self.assertEqual(conn.call_count, 1)

    @patch("icon.PublicHTTPS")
    def test_size_bound(self, conn):
        r = conn.return_value.getresponse.return_value.__enter__.return_value
        r.status = 200
        r.getheader.side_effect = {"Content-Type": "image/png"}.get
        r.read.return_value = b"a" * (LIMIT + 1)
        self.assertIsNone(image("https://test.example/"))
        r.read.assert_called_once_with(LIMIT + 1)
