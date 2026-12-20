from decimal import Decimal

from grades.models import SubjectGradingPolicy, transmute_score
from learning_modules.models import (
    LearningContextType,
    ModuleActivityAttempt,
    ModuleActivityAttemptReset,
)


def attempt_is_submitted(attempt):
    return attempt.status == ModuleActivityAttempt.Status.SUBMITTED


def attempt_passed(attempt):
    if not attempt_is_submitted(attempt) or attempt.score is None:
        return False
    threshold = attempt.passing_score_snapshot
    if threshold is not None:
        return Decimal(attempt.score) >= Decimal(threshold)
    return (
        attempt.max_score is not None
        and Decimal(attempt.max_score) > 0
        and Decimal(attempt.score) >= Decimal(attempt.max_score)
    )


def latest_activity_attempt_reset(activity, student, context_type, schedule):
    if context_type != LearningContextType.CLASS or not schedule:
        return None
    return ModuleActivityAttemptReset.objects.filter(
        activity=activity,
        student=student,
        schedule=schedule,
    ).order_by('-created_at', '-id').first()


def latest_activity_attempt_resets(activities, student, context_type, schedule):
    if context_type != LearningContextType.CLASS or not schedule or not activities:
        return {}
    resets = ModuleActivityAttemptReset.objects.filter(
        activity__in=activities,
        student=student,
        schedule=schedule,
    ).order_by('activity_id', '-created_at', '-id')
    latest = {}
    for reset in resets:
        latest.setdefault(reset.activity_id, reset)
    return latest


def evaluate_main_activity_state(activity, attempts, attempt_reset=None, *, submissions_closed=False):
    attempts = list(attempts)
    visible_attempts = [
        attempt for attempt in attempts
        if attempt.status != ModuleActivityAttempt.Status.SUPERSEDED
    ]
    submitted = [attempt for attempt in visible_attempts if attempt_is_submitted(attempt)]
    active = next((
        attempt for attempt in visible_attempts
        if attempt.status == ModuleActivityAttempt.Status.IN_PROGRESS
        and attempt.submission_method == ModuleActivityAttempt.SubmissionMethod.ONLINE
    ), None)
    paper_attempt = next((
        attempt for attempt in submitted
        if attempt.submission_method == ModuleActivityAttempt.SubmissionMethod.PAPER
    ), None)
    passed_attempts = [attempt for attempt in submitted if attempt_passed(attempt)]
    scored = [
        attempt for attempt in submitted
        if attempt.score is not None and attempt.max_score is not None
        and Decimal(attempt.max_score) > 0
    ]
    best = max(
        scored,
        key=lambda attempt: (
            Decimal(attempt.score) / Decimal(attempt.max_score),
            Decimal(attempt.score),
            attempt.attempt_number,
        ),
        default=None,
    )
    exhausted = len(submitted) >= activity.max_attempts
    paper_terminal = paper_attempt is not None
    review_unlocked = paper_terminal or bool(passed_attempts) or exhausted
    if paper_terminal:
        requirement_met = True
    elif activity.passing_score is None:
        requirement_met = bool(submitted)
    else:
        requirement_met = bool(passed_attempts) or exhausted
    if attempt_reset:
        current_cycle_attempts = [
            attempt for attempt in visible_attempts
            if attempt.id > attempt_reset.attempt_id_cutoff
            and attempt.submission_method == ModuleActivityAttempt.SubmissionMethod.ONLINE
        ]
        current_cycle_submitted = [
            attempt for attempt in current_cycle_attempts if attempt_is_submitted(attempt)
        ]
        attempt_limit = attempt_reset.attempt_limit
    else:
        current_cycle_attempts = visible_attempts
        current_cycle_submitted = submitted
        attempt_limit = activity.max_attempts
    attempts_remaining = 0 if paper_terminal else max(
        attempt_limit - len(current_cycle_attempts),
        0,
    )
    best_percentage = None
    best_grade = None
    if best:
        best_percentage = (
            Decimal(best.score) / Decimal(best.max_score) * Decimal('100')
        ).quantize(Decimal('0.1'))
        policy = SubjectGradingPolicy.objects.filter(
            subject_id=activity.module.subject_id,
        ).only('transmutation_base', 'transmutation_scale').first()
        best_grade = transmute_score(
            Decimal(best.score),
            Decimal(best.max_score),
            getattr(policy, 'transmutation_base', Decimal('60')),
            getattr(policy, 'transmutation_scale', Decimal('40')),
        ).quantize(Decimal('0.1'))

    return {
        'activity': activity.id,
        'attempt_limit': attempt_limit,
        'attempt_count': len(visible_attempts),
        'submitted_count': len(submitted),
        'cycle_attempt_count': len(current_cycle_attempts),
        'cycle_submitted_count': len(current_cycle_submitted),
        'reset_applied': attempt_reset is not None,
        'active_attempt_is_in_cycle': (
            active is not None
            and (
                attempt_reset is None
                or active.id > attempt_reset.attempt_id_cutoff
            )
        ),
        'attempts_remaining': attempts_remaining,
        'active_attempt_id': active.id if active else None,
        'best_attempt_id': best.id if best else None,
        'best_percentage': str(best_percentage) if best_percentage is not None else None,
        'best_grade': str(best_grade) if best_grade is not None else None,
        'passed': bool(passed_attempts),
        'review_unlocked': review_unlocked,
        'requirement_met': requirement_met,
        'paper_terminal': paper_terminal,
        'paper_attempt_id': paper_attempt.id if paper_attempt else None,
        'submissions_closed': submissions_closed,
        'can_start_attempt': (
            not submissions_closed and not paper_terminal and active is None and attempts_remaining > 0
        ),
    }


def activity_states_for_attempts(activities, attempts, attempt_resets=None, *, submissions_closed=False):
    attempts_by_activity = {}
    for attempt in attempts:
        attempts_by_activity.setdefault(attempt.activity_id, []).append(attempt)
    return [
        evaluate_main_activity_state(
            activity,
            attempts_by_activity.get(activity.id, []),
            (attempt_resets or {}).get(activity.id),
            submissions_closed=submissions_closed,
        )
        for activity in activities
    ]
