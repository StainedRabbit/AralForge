from decimal import Decimal, ROUND_HALF_UP
from collections import defaultdict

from django.db import transaction
from django.db.models import Q, Sum
from django.utils import timezone

from .models import (
    FinalGrade,
    GradeCategory,
    GradeCompletionStatus,
    GradeItem,
    GradeItemSourceType,
    GradingPeriod,
    PeriodGrade,
    StudentCategoryGrade,
    StudentGradeItemScore,
    SubjectGradingPolicy,
    transmute_score,
)
from .source_sync import normalized_score


LESSON_QUIZ_ITEMS = Q(
    source_type=GradeItemSourceType.MODULE_ACTIVITY,
    module_activity__lesson__isnull=False,
)
HIDDEN_LESSON_QUIZZES = LESSON_QUIZ_ITEMS & ~Q(
    module_activity__is_published=True,
    module_activity__module__is_published=True,
    module_activity__lesson__is_published=True,
    module_activity__lesson__topic__is_published=True,
    module_activity__lesson__topic__module__is_published=True,
)


def grade_items_with_visibility(items):
    return items.annotate(hidden_quiz=HIDDEN_LESSON_QUIZZES)


def grade_item_scores(items, student_ids):
    """Return the scores eligible for calculation, keyed by student and item."""
    from learning_modules.models import ModuleActivityAttempt

    hidden_items = {item.pk: item for item in items if item.hidden_quiz}
    scores = {
        (score.student_id, score.grade_item_id): score
        for score in StudentGradeItemScore.objects.filter(
            student_id__in=student_ids,
            grade_item_id__in=[item.pk for item in items],
        ).order_by().only('student_id', 'grade_item_id', 'raw_score', 'status', 'origin', 'remarks')
        if score.grade_item_id not in hidden_items
        or score.origin != StudentGradeItemScore.Origin.AUTOMATIC
    }
    if hidden_items:
        paper_scores = ModuleActivityAttempt.objects.filter(
            student_id__in=student_ids,
            paper_grade_item_id__in=hidden_items,
            submission_method=ModuleActivityAttempt.SubmissionMethod.PAPER,
            status=ModuleActivityAttempt.Status.SUBMITTED,
        ).order_by().values_list('student_id', 'paper_grade_item_id', 'score', 'max_score')
        for student_id, item_id, earned, maximum in paper_scores:
            key = (student_id, item_id)
            if key in scores:
                continue
            raw_score = normalized_score(earned, maximum, hidden_items[item_id].points_possible)
            if raw_score is not None:
                scores[key] = StudentGradeItemScore(
                    student_id=student_id,
                    grade_item_id=item_id,
                    raw_score=raw_score.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP),
                    origin=StudentGradeItemScore.Origin.AUTOMATIC,
                )
    return scores


def policy_for_subject(subject):
    policy, _ = SubjectGradingPolicy.objects.get_or_create(subject=subject)
    return policy


def weighted_category_values(raw, total, weight, policy):
    transmuted = transmute_score(
        raw, total,
        getattr(policy, 'transmutation_base', Decimal('60')),
        getattr(policy, 'transmutation_scale', Decimal('40')),
    )
    return transmuted, transmuted * weight / Decimal('100') if transmuted is not None else None


def item_category_values(items, scores):
    items = [item for item in items if not item.hidden_quiz or item.pk in scores]
    resolved = len(scores)
    pending = len(items) - resolved
    graded = {
        item_id: score for item_id, score in scores.items()
        if score.status == StudentGradeItemScore.Status.GRADED and score.raw_score is not None
    }
    raw = total = None
    if pending:
        completion = GradeCompletionStatus.PENDING
        reason = f'{pending} required item(s) are unresolved.'
    elif not graded:
        completion = GradeCompletionStatus.NOT_APPLICABLE
        reason = 'Every required item is excused.' if items else 'No published quizzes or manually recorded scores.'
    else:
        completion = GradeCompletionStatus.COMPLETE
        reason = ''
        raw = sum((score.raw_score for score in graded.values()), Decimal('0'))
        total = sum((item.points_possible for item in items if item.pk in graded), Decimal('0'))
    return {
        'raw_score': raw, 'total_score': total, 'completion_status': completion,
        'required_item_count': len(items), 'resolved_item_count': resolved,
        'pending_item_count': pending, 'withheld_reason': reason,
    }


def compute_student_category_grade(
    student, grade_category, raw_score, total_score, is_item_computed=False, schedule=None,
    completion_status=GradeCompletionStatus.COMPLETE, required_item_count=0,
    resolved_item_count=0, pending_item_count=0, withheld_reason='',
):
    policy = policy_for_subject(grade_category.subject)
    transmuted_grade = None
    weighted_score = None
    if completion_status == GradeCompletionStatus.COMPLETE:
        transmuted_grade, weighted_score = weighted_category_values(
            raw_score, total_score, grade_category.weight, policy,
        )

    return StudentCategoryGrade.objects.update_or_create(
        student=student, subject=grade_category.subject, grade_category=grade_category, schedule=schedule,
        defaults={
            'raw_score': raw_score, 'total_score': total_score,
            'transmuted_grade': transmuted_grade, 'weighted_score': weighted_score,
            'is_item_computed': is_item_computed, 'completion_status': completion_status,
            'required_item_count': required_item_count, 'resolved_item_count': resolved_item_count,
            'pending_item_count': pending_item_count, 'withheld_reason': withheld_reason,
        },
    )[0]


def compute_period_grade(student, subject, grading_period, schedule=None):
    # Legacy aggregate rows have no grade items and retain their historical behavior.
    if schedule is None:
        result = StudentCategoryGrade.objects.filter(
            student=student, subject=subject, schedule=None,
            grade_category__grading_period=grading_period,
        ).aggregate(total=Sum('weighted_score'))
        status = GradeCompletionStatus.COMPLETE if result['total'] is not None else GradeCompletionStatus.PENDING
        return PeriodGrade.objects.update_or_create(
            student=student, subject=subject, grading_period=grading_period, schedule=None,
            defaults={'raw_score': result['total'], 'completion_status': status},
        )[0]

    categories = list(GradeCategory.objects.filter(subject=subject, grading_period=grading_period))
    category_grades = {
        grade.grade_category_id: grade
        for grade in StudentCategoryGrade.objects.filter(
            student=student, subject=subject, schedule=schedule,
            grade_category__grading_period=grading_period,
        )
    }
    values = period_grade_values(categories, category_grades)
    return PeriodGrade.objects.update_or_create(
        student=student, subject=subject, grading_period=grading_period, schedule=schedule,
        defaults=values,
    )[0]


def period_grade_values(categories, grades):
    required = sum(grade.required_item_count for grade in grades.values())
    resolved = sum(grade.resolved_item_count for grade in grades.values())
    pending = sum(grade.pending_item_count for grade in grades.values())
    raw_score = None
    completion = GradeCompletionStatus.PENDING
    reason = 'Required grade items are still pending.'
    if not categories or sum(category.weight for category in categories) != Decimal('100'):
        reason = 'Category weights must total exactly 100%.'
    elif all(
        category.id in grades
        and grades[category.id].completion_status in {
            GradeCompletionStatus.COMPLETE, GradeCompletionStatus.NOT_APPLICABLE,
        }
        for category in categories
    ):
        applicable = [
            grade for grade in grades.values()
            if grade.completion_status == GradeCompletionStatus.COMPLETE
        ]
        applicable_weight = sum(grade.grade_category.weight for grade in applicable)
        if applicable_weight:
            raw_score = sum(grade.weighted_score for grade in applicable) * Decimal('100') / applicable_weight
            completion = GradeCompletionStatus.COMPLETE
            reason = ''
        else:
            completion = GradeCompletionStatus.NOT_APPLICABLE
            reason = 'There are no graded categories with a positive weight.'
    return {
        'raw_score': raw_score, 'completion_status': completion,
        'required_item_count': required, 'resolved_item_count': resolved,
        'pending_item_count': max(required - resolved, pending), 'withheld_reason': reason,
    }


def compute_final_grade(student, subject, schedule=None):
    period_grades = {
        grade.grading_period: grade
        for grade in PeriodGrade.objects.filter(student=student, subject=subject, schedule=schedule)
    }
    if schedule is None:
        available = [grade for grade in period_grades.values() if grade.raw_score is not None]
        status = GradeCompletionStatus.COMPLETE if available else GradeCompletionStatus.PENDING
        values = {period: period_grades.get(period).raw_score if period in period_grades else None for period in GradingPeriod.values}
        final = FinalGrade.objects.update_or_create(
            student=student, subject=subject, schedule=None,
            defaults={
                'prelim_grade': values[GradingPeriod.PRELIM], 'midterm_grade': values[GradingPeriod.MIDTERM],
                'prefinal_grade': values[GradingPeriod.PREFINAL], 'final_period_grade': values[GradingPeriod.FINAL],
                'completion_status': status, 'completed_period_count': len(available),
                'required_period_count': len(available),
            },
        )[0]
        if available:
            final.final_grade = sum(grade.raw_score for grade in available) / len(available)
            FinalGrade.objects.filter(pk=final.pk).update(final_grade=final.final_grade)
        return final

    values = scheduled_final_values(period_grades, getattr(subject, 'grading_policy', None))
    final = FinalGrade(subject=subject, schedule=schedule, **values)
    return FinalGrade.objects.update_or_create(
        student=student, subject=subject, schedule=schedule,
        defaults={**values, 'final_grade': final.calculate_final_grade()},
    )[0]


def scheduled_final_values(grades, policy):
    values = {
        period: grades[period].raw_score
        if period in grades and grades[period].completion_status == GradeCompletionStatus.COMPLETE
        else None
        for period in GradingPeriod.values
    }
    unresolved = [
        GradingPeriod(period).label
        for period, value in values.items()
        if value is None and not (
            period in grades
            and grades[period].completion_status == GradeCompletionStatus.NOT_APPLICABLE
            and grades[period].required_item_count == 0
        )
    ]
    completed = sum(value is not None for value in values.values())
    applicable_weight = sum(
        (policy.period_weight(period) if policy else 25)
        for period, value in values.items() if value is not None
    )
    completion = GradeCompletionStatus.PENDING if unresolved else (
        GradeCompletionStatus.COMPLETE if applicable_weight
        else GradeCompletionStatus.NOT_APPLICABLE
    )
    return {
        'prelim_grade': values[GradingPeriod.PRELIM], 'midterm_grade': values[GradingPeriod.MIDTERM],
        'prefinal_grade': values[GradingPeriod.PREFINAL], 'final_period_grade': values[GradingPeriod.FINAL],
        'completion_status': completion,
        'completed_period_count': completed,
        'required_period_count': completed + len(unresolved),
        'withheld_reason': f"Unresolved grading periods: {', '.join(unresolved)}." if unresolved else '',
    }


def recompute_from_item_score(item_score):
    return recompute_student_category_from_items(
        item_score.student, item_score.grade_item.grade_category, item_score.grade_item.schedule
    )


@transaction.atomic
def recompute_student_category_from_items(student, grade_category, schedule=None):
    items = list(grade_items_with_visibility(GradeItem.objects.filter(
        grade_category=grade_category, schedule=schedule, is_required=True
    )).order_by('id'))
    scores = {
        item_id: score
        for (_, item_id), score in grade_item_scores(items, [student.pk]).items()
    }

    if schedule is not None and not items:
        StudentCategoryGrade.objects.filter(
            student=student, grade_category=grade_category, schedule=schedule
        ).delete()
        category_grade = None
    elif schedule is None and not items:
        category_grade = StudentCategoryGrade.objects.filter(
            student=student, grade_category=grade_category, schedule=None
        ).first()
    else:
        category_grade = compute_student_category_grade(
            student, grade_category, is_item_computed=True, schedule=schedule,
            **item_category_values(items, scores),
        )

    period_grade = compute_period_grade(student, grade_category.subject, grade_category.grading_period, schedule)
    final_grade = compute_final_grade(student, grade_category.subject, schedule)
    return category_grade, period_grade, final_grade


def recompute_all_for_student(student, schedule):
    subject = schedule.subject
    for category in GradeCategory.objects.filter(subject=subject):
        recompute_student_category_from_items(student, category, schedule)


def recompute_grade_target_for_students(student_ids, grade_category, schedule=None):
    """Recompute one category target without per-student schedule queries."""
    student_ids = {int(student_id) for student_id in student_ids}
    if not student_ids:
        return {'categories': 0, 'periods': 0, 'finals': 0}

    if schedule is not None:
        return recompute_student_categories_bulk({
            (student_id, grade_category.id, schedule.id)
            for student_id in student_ids
        })

    # Legacy aggregate grades are not schedule-scoped and are intentionally
    # handled by the original single-student calculation path.
    student_model = StudentGradeItemScore._meta.get_field('student').remote_field.model
    for student in student_model.objects.filter(id__in=student_ids):
        recompute_student_category_from_items(student, grade_category, schedule=None)
    return {
        'categories': len(student_ids),
        'periods': len(student_ids),
        'finals': len(student_ids),
    }


def recompute_linked_quiz_grades(items):
    """Refresh stored grades for classes affected by quiz visibility."""
    from subjects.models import ScheduleStudent

    targets = items.filter(is_required=True).order_by().values_list(
        'grade_category_id', 'schedule_id',
    ).distinct()
    for category_id, schedule_id in targets.iterator():
        student_ids = set(StudentCategoryGrade.objects.filter(
            grade_category_id=category_id, schedule_id=schedule_id,
        ).values_list('student_id', flat=True))
        if schedule_id is None:
            category = GradeCategory.objects.get(pk=category_id)
            recompute_grade_target_for_students(student_ids, category)
            continue
        student_ids.update(ScheduleStudent.objects.filter(
            schedule_id=schedule_id, is_active=True,
        ).values_list('student_id', flat=True))
        students = sorted(student_ids)
        for offset in range(0, len(students), 250):
            recompute_student_categories_bulk({
                (student_id, category_id, schedule_id)
                for student_id in students[offset:offset + 250]
            })


def _bulk_save(model, rows, existing, key, fields):
    creates = []
    updates = []
    field_attributes = tuple(
        (field_name, model._meta.get_field(field_name).attname)
        for field_name in fields
    )
    for row in rows:
        current = existing.get(key(row))
        if current is None:
            creates.append(row)
            continue
        for _field_name, attribute_name in field_attributes:
            setattr(current, attribute_name, getattr(row, attribute_name))
        updates.append(current)
    if creates:
        model.objects.bulk_create(creates, batch_size=500)
    if updates:
        model.objects.bulk_update(updates, fields, batch_size=500)


@transaction.atomic
def recompute_student_categories_bulk(affected):
    """Recompute schedule grades with bounded queries and bulk writes.

    ``affected`` contains ``(student_id, category_id, schedule_id)`` tuples.
    It is intentionally schedule-scoped; legacy rows without a schedule retain
    the existing single-record calculation path.
    """
    affected = {(int(student), int(category), int(schedule)) for student, category, schedule in affected}
    if not affected:
        return {'categories': 0, 'periods': 0, 'finals': 0}

    student_ids = {student for student, _, _ in affected}
    category_ids = {category for _, category, _ in affected}
    schedule_ids = {schedule for _, _, schedule in affected}
    categories = {
        category.id: category
        for category in GradeCategory.objects.filter(id__in=category_ids).select_related(
            'subject', 'subject__grading_policy',
        )
    }
    items = list(grade_items_with_visibility(GradeItem.objects.filter(
        grade_category_id__in=category_ids,
        schedule_id__in=schedule_ids,
        is_required=True,
    )).only('id', 'grade_category_id', 'schedule_id', 'points_possible'))
    items_by_target = defaultdict(list)
    for item in items:
        items_by_target[(item.schedule_id, item.grade_category_id)].append(item)
    scores = grade_item_scores(items, student_ids)
    existing_categories = {
        (row.schedule_id, row.student_id, row.grade_category_id): row
        for row in StudentCategoryGrade.objects.select_for_update().filter(
            schedule_id__in=schedule_ids,
            student_id__in=student_ids,
            grade_category_id__in=category_ids,
        )
    }
    now = timezone.now()
    category_rows = []
    empty_targets = []
    period_targets = set()
    for student_id, category_id, schedule_id in affected:
        category = categories[category_id]
        target_items = items_by_target[(schedule_id, category_id)]
        period_targets.add((student_id, category.subject_id, category.grading_period, schedule_id))
        if not target_items:
            empty_targets.append((schedule_id, student_id, category_id))
            continue
        category_scores = {item.pk: scores[(student_id, item.pk)] for item in target_items if (student_id, item.pk) in scores}
        values = item_category_values(target_items, category_scores)
        transmuted = weighted = None
        if values['completion_status'] == GradeCompletionStatus.COMPLETE:
            transmuted, weighted = weighted_category_values(
                values['raw_score'], values['total_score'], category.weight,
                getattr(category.subject, 'grading_policy', None),
            )
        category_rows.append(StudentCategoryGrade(
            schedule_id=schedule_id, subject_id=category.subject_id, student_id=student_id,
            grade_category_id=category_id, transmuted_grade=transmuted, weighted_score=weighted,
            is_item_computed=True, computed_at=now, **values,
        ))
    if empty_targets:
        empty_grade_ids = [
            existing_categories[target].id
            for target in empty_targets
            if target in existing_categories
        ]
        if empty_grade_ids:
            StudentCategoryGrade.objects.filter(id__in=empty_grade_ids).delete()
    category_fields = (
        'subject', 'raw_score', 'total_score', 'transmuted_grade', 'weighted_score',
        'is_item_computed', 'completion_status', 'required_item_count',
        'resolved_item_count', 'pending_item_count', 'withheld_reason', 'computed_at',
    )
    _bulk_save(
        StudentCategoryGrade,
        category_rows,
        existing_categories,
        lambda row: (row.schedule_id, row.student_id, row.grade_category_id),
        category_fields,
    )

    period_subject_ids = {subject for _, subject, _, _ in period_targets}
    period_names = {period for _, _, period, _ in period_targets}
    period_categories = list(GradeCategory.objects.filter(
        subject_id__in=period_subject_ids,
        grading_period__in=period_names,
    ))
    categories_by_period = defaultdict(list)
    for category in period_categories:
        categories_by_period[(category.subject_id, category.grading_period)].append(category)
    category_grades = defaultdict(dict)
    for grade in StudentCategoryGrade.objects.filter(
        schedule_id__in=schedule_ids,
        student_id__in=student_ids,
        grade_category_id__in=[category.id for category in period_categories],
    ).select_related('grade_category'):
        category_grades[(grade.schedule_id, grade.student_id, grade.grade_category.grading_period)][grade.grade_category_id] = grade
    existing_periods = {
        (row.schedule_id, row.student_id, row.grading_period): row
        for row in PeriodGrade.objects.select_for_update().filter(
            schedule_id__in=schedule_ids,
            student_id__in=student_ids,
            grading_period__in=period_names,
        )
    }
    period_rows = []
    final_targets = set()
    for student_id, subject_id, period, schedule_id in period_targets:
        configured = categories_by_period[(subject_id, period)]
        grades = category_grades[(schedule_id, student_id, period)]
        period_rows.append(PeriodGrade(
            schedule_id=schedule_id,
            subject_id=subject_id,
            student_id=student_id,
            grading_period=period,
            computed_at=now,
            **period_grade_values(configured, grades),
        ))
        final_targets.add((student_id, subject_id, schedule_id))
    period_fields = (
        'subject', 'raw_score', 'completion_status', 'required_item_count',
        'resolved_item_count', 'pending_item_count', 'withheld_reason', 'computed_at',
    )
    _bulk_save(
        PeriodGrade,
        period_rows,
        existing_periods,
        lambda row: (row.schedule_id, row.student_id, row.grading_period),
        period_fields,
    )

    subjects = {
        category.subject_id: category.subject
        for category in categories.values()
    }
    periods_by_student = defaultdict(dict)
    for grade in PeriodGrade.objects.filter(
        schedule_id__in=schedule_ids,
        student_id__in=student_ids,
    ):
        periods_by_student[(grade.schedule_id, grade.student_id)][grade.grading_period] = grade
    existing_finals = {
        (row.schedule_id, row.student_id): row
        for row in FinalGrade.objects.select_for_update().filter(
            schedule_id__in=schedule_ids,
            student_id__in=student_ids,
        )
    }
    final_rows = []
    for student_id, subject_id, schedule_id in final_targets:
        subject = subjects[subject_id]
        final = FinalGrade(
            schedule_id=schedule_id, subject=subject, student_id=student_id, computed_at=now,
            **scheduled_final_values(
                periods_by_student[(schedule_id, student_id)],
                getattr(subject, 'grading_policy', None),
            ),
        )
        final.final_grade = final.calculate_final_grade()
        final_rows.append(final)
    final_fields = (
        'subject', 'prelim_grade', 'midterm_grade', 'prefinal_grade',
        'final_period_grade', 'final_grade', 'completion_status',
        'completed_period_count', 'required_period_count', 'withheld_reason', 'computed_at',
    )
    _bulk_save(
        FinalGrade,
        final_rows,
        existing_finals,
        lambda row: (row.schedule_id, row.student_id),
        final_fields,
    )
    return {
        'categories': len(category_rows),
        'periods': len(period_rows),
        'finals': len(final_rows),
    }
