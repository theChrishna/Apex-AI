import requests
import sys
import time
import random

# Default unchanged. Pass another URL when 9080 is taken (on one laptop NahimicService.exe holds it):
#   python traffic_gen.py http://localhost:9081/productpage
PRODUCTPAGE_URL = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:9080/productpage"

if __name__ == "__main__":
    print("Generating traffic. Press Ctrl+C to stop.")
    try:
        while True:
            try:
                response = requests.get(PRODUCTPAGE_URL, timeout=5)
                print(f"Hit productpage — status {response.status_code}")
            except requests.exceptions.RequestException as e:
                print(f"Request failed: {e}")

            time.sleep(random.uniform(2, 5))
    except KeyboardInterrupt:
        print("\nStopped by user.")