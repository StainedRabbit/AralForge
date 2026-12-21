from collections import Counter, defaultdict
from decimal import Decimal

from django.core.management.base import BaseCommand

from grades.models import FinalGrade, GradeCategory, GradeItem, GradingPeriod, PeriodGrade, StudentCategoryGrade
from grades.services import grade_item_scores, grade_items_with_visibility, item_category_values, period_grade_values, scheduled_final_values, weighted_category_values
from subjects.models import SubjectSchedule


def current_values(values):
    return {
        name: value.quantize(Decimal('0.01')) if isinstance(value, Decimal) else value
        for name, value in values.items() if name != 'withheld_reason'
    }


def differs(record, values):
    return (record is not None) if values is None else (
        record is None or any(getattr(record, name) != value for name, value in values.items())
    )


def audit_schedule(schedule):
    policy = getattr(schedule.subject, 'grading_policy', None)
    categories = list(GradeCategory.objects.filter(subject=schedule.subject))
    items_by_category = defaultdict(list)
    items = list(grade_items_with_visibility(GradeItem.objects.filter(schedule=schedule, is_required=True)))
    for item in items:
        items_by_category[item.grade_category_id].append(item)
    student_ids = list(schedule.students.filter(is_active=True).values_list('student_id', flat=True))
    counts = Counter()
    categories_by_period = defaultdict(list)
    for category in categories:
        categories_by_period[category.grading_period].append(category)

    for offset in range(0, len(student_ids), 250):
        batch = student_ids[offset:offset + 250]
        scores = grade_item_scores(items, batch)
        stored_categories = {(row.student_id, row.grade_category_id): row for row in StudentCategoryGrade.objects.filter(schedule=schedule, student_id__in=batch)}
        stored_periods = {(row.student_id, row.grading_period): row for row in PeriodGrade.objects.filter(schedule=schedule, student_id__in=batch)}
        stored_finals = {row.student_id: row for row in FinalGrade.objects.filter(schedule=schedule, student_id__in=batch)}
        for student_id in batch:
            calculated = {}
            for category in categories:
                category_items = items_by_category[category.pk]
                values = None
                if category_items:
                    category_scores = {item.pk: scores[(student_id, item.pk)] for item in category_items if (student_id, item.pk) in scores}
                    values = item_category_values(category_items, category_scores)
                    transmuted, weighted = weighted_category_values(values['raw_score'], values['total_score'], category.weight, policy)
                    values = current_values({**values, 'transmuted_grade': transmuted, 'weighted_score': weighted})
                    calculated[category.pk] = StudentCategoryGrade(grade_category=category, **values)
                counts['category'] += differs(stored_categories.get((student_id, category.pk)), values)
            periods = {}
            for period in GradingPeriod.values:
                configured = categories_by_period[period]
                if not configured:
                    continue
                values = current_values(period_grade_values(configured, {
                    category.pk: calculated[category.pk] for category in configured if category.pk in calculated
                }))
                periods[period] = PeriodGrade(**values)
                counts['period'] += differs(stored_periods.get((student_id, period)), values)
            if periods:
                values = scheduled_final_values(periods, policy)
                final = FinalGrade(subject=schedule.subject, schedule=schedule, **values)
                values['final_grade'] = final.calculate_final_grade()
                counts['overall'] += differs(stored_finals.get(student_id), current_values(values))
    return len(student_ids), counts


class Command(BaseCommand):
    help = 'Compare stored grades for active enrollments with current calculation rules without writing any records.'

    def add_arguments(self, parser):
        parser.add_argument('--schedule', type=int, help='Compare one class, including an archived class.')

    def handle(self, *args, **options):
        schedules = SubjectSchedule.objects.select_related('subject', 'subject__grading_policy').order_by('pk')
        schedules = schedules.filter(pk=options['schedule']) if options['schedule'] else schedules.filter(is_active=True)
        for schedule in schedules.iterator():
            roster, counts = audit_schedule(schedule)
            self.stdout.write(
                f"Class {schedule.pk}, {roster} students — differing categories {counts['category']}, "
                f"periods {counts['period']}, overall grades {counts['overall']}."
            )
