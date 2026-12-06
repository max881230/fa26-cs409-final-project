import argparse

from .db import Settings, connect, migrate
from .demo import load_demo_listings
from .discovery import refresh_listings


def main():
    parser = argparse.ArgumentParser(description="Manage the workspace database.")
    parser.add_argument("command", choices=["migrate", "seed-demo", "refresh-listings"])
    command = parser.parse_args().command
    settings = Settings.from_env()
    if command == "migrate":
        migrate(settings)
        print("Database migrations applied.")
    elif command == "seed-demo":
        with connect(settings) as db:
            load_demo_listings(db)
        print("Synthetic demo listings loaded. Open the demo to seed its tracker.")
    else:
        count = refresh_listings(settings, force=True)
        if count is None:
            print("Listing refresh already in progress.")
        else:
            print(f"Refreshed {count} software listings from SimplifyJobs.")


if __name__ == "__main__":
    main()
