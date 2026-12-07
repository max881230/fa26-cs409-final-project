import re
from datetime import date, datetime
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    AnyHttpUrl, BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter,
    field_validator, model_validator,
)
from pydantic.alias_generators import to_camel


Stage = Literal["Saved", "Applied", "Interviewing", "Offered", "Rejected", "Withdrawn"]
CareerLevel = Literal["", "Intern", "New Grad", "Experienced"]
Arrangement = Literal["", "Remote", "Hybrid", "In person"]
Id = Annotated[str, StringConstraints(min_length=1, max_length=500)]
MAX_NAME_LENGTH = 300
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_NAME_LENGTH)]
SourceId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,200}$")]
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?"
                       r"(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)")


def parse_timestamp(value):
    if not TIMESTAMP.fullmatch(value) or value.endswith("-00:00"):
        raise ValueError("Use an RFC 3339 timestamp with a known offset.")
    return datetime.fromisoformat(value)


class Payload(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, extra="forbid")

    def wire(self):
        return self.model_dump(mode="json", by_alias=True, exclude_unset=True)


class DateOnly(Payload):
    date: str

    @field_validator("date")
    @classmethod
    def valid_date(cls, value):
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError("Use YYYY-MM-DD for a date-only deadline.")
        return value


class Timed(Payload):
    starts_at: str
    time_zone: Name

    @model_validator(mode="after")
    def valid_time(self):
        start = parse_timestamp(self.starts_at)
        try:
            local = start.astimezone(ZoneInfo(self.time_zone))
        except ZoneInfoNotFoundError as error:
            raise ValueError("Use a recognized IANA time zone.") from error
        except OverflowError as error:
            raise ValueError("The schedule is outside the supported date range.") from error
        if local.utcoffset() != start.utcoffset():
            raise ValueError("Offset must agree with the event time zone.")
        return self


When = DateOnly | Timed


class Preferences(Payload):
    career_level: CareerLevel = ""
    location: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)] = ""
    work_arrangement: Arrangement = ""


class TrackListing(Payload):
    stage: Literal["Saved", "Applied"]


class SkipListing(Payload):
    skipped: bool


class EditApplication(Payload):
    stage: Stage | None = None
    notes: Annotated[str, StringConstraints(max_length=20000)] | None = None

    @model_validator(mode="after")
    def has_changes(self):
        if self.stage is None and self.notes is None:
            raise ValueError("Supply a stage or notes.")
        return self


class Source(Payload):
    mailbox_id: SourceId
    message_id: SourceId


class NewApplication(Payload):
    company: Name
    role: Name


http_url = TypeAdapter(AnyHttpUrl)


class EventProposal(Payload):
    action: Literal["create", "replace"]
    replaces_event_id: Id | None
    title: Name
    kind: Literal["Interview", "Deadline"]
    when: When | None
    url: str | None

    @field_validator("url")
    @classmethod
    def valid_url(cls, value):
        if value is not None:
            http_url.validate_python(value)
        return value

    @model_validator(mode="after")
    def valid_event(self):
        if self.action == "create" and self.replaces_event_id is not None:
            raise ValueError("A new event has no replacement target.")
        if self.kind == "Interview" and isinstance(self.when, DateOnly):
            raise ValueError("An interview requires a time and time zone.")
        return self


class RecordSuggestion(Payload):
    source: Source
    app_id: Id | None
    candidate_app_ids: list[Id] = Field(default_factory=list, max_length=100)
    new_application: NewApplication | None = None
    title: Name
    from_: Name = Field(alias="from")
    excerpt: Annotated[str, StringConstraints(min_length=1, max_length=10000)]
    received_at: str
    suggested_stage: Stage | None
    event: EventProposal | None

    @field_validator("received_at")
    @classmethod
    def valid_receipt(cls, value):
        if not value.endswith("Z"):
            raise ValueError("Use UTC for the message receipt time.")
        parse_timestamp(value)
        return value

    @model_validator(mode="after")
    def valid_match(self):
        if self.candidate_app_ids and self.app_id:
            raise ValueError("Candidates apply to unresolved suggestions.")
        if len(self.candidate_app_ids) != len(set(self.candidate_app_ids)):
            raise ValueError("Candidate application IDs must be unique.")
        if self.new_application and (self.app_id or self.candidate_app_ids or self.event):
            raise ValueError("New applications are proposed by unmatched, stage-only receipts.")
        if self.event and self.event.replaces_event_id and not self.app_id:
            raise ValueError("A resolved event target requires a matched application.")
        return self


class Decision(Payload):
    status: Literal["accepted", "ignored"]
    stage: Stage | None = None
    app_id: Id | None = None
    create_application: Literal[True] | None = None
    manual_application: NewApplication | None = None
    replaces_event_id: Id | None = None
    when: When | None = None

    @model_validator(mode="after")
    def valid_decision(self):
        if self.status == "ignored" and self.model_fields_set != {"status"}:
            raise ValueError("An ignore decision takes only its status.")
        if self.status == "accepted" and not self.stage:
            raise ValueError("Choose a stage to confirm.")
        if sum(map(bool, (self.app_id, self.create_application, self.manual_application))) > 1:
            raise ValueError("Select an application or confirm a new one.")
        return self
