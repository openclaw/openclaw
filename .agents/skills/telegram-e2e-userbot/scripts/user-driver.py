#!/usr/bin/env python3
"""Bridge frozen QA candidates that still invoke python3 user-driver.py."""

import os
import sys

driver = os.path.join(os.path.dirname(os.path.abspath(__file__)), "user-driver.mjs")
os.execvp("node", ["node", driver, *sys.argv[1:]])
