Feature: Realtime filters

  @mappings @realtime
  Scenario: Match the path prefixes of the objects of an array
    Given an existing collection "nyc-open-data":"yellow-taxi"
    And I subscribe to "nyc-open-data":"yellow-taxi" notifications with the filters:
      """
      {
        "regexp": { "groups.path": "^site-a(\\.|$)" }
      }
      """
    When I "create" the following multiple documents:
      | _id     | body                                                            |
      | "taxi1" | { "groups": [{ "path": "other" }, { "path": "site-a.zone-1" }] } |
      | "taxi2" | { "groups": [{ "path": "site-ab" }] }                           |
      | "taxi3" | { "groups": [{ "path": "site-a" }] }                            |
    Then I should receive realtime notifications for "nyc-open-data":"yellow-taxi" matching:
      | result._id |
      | "taxi1"    |
      | "taxi3"    |
